import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { handleEmail, ingestParsedEmail } from "../email-handler";
import { parseRaw } from "../lib/email-parser";
import {
  resolveMatchingRule,
  validateInboxRulePattern,
} from "../lib/inbox-rules";
import { inboxRules } from "../db/inbox-rules.schema";
import { emails } from "../db/emails.schema";
import { people } from "../db/people.schema";
import { attachments } from "../db/attachments.schema";
import { spamEmails } from "../db/spam.schema";
import { blocklist } from "../db/blocklist.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { sequences } from "../db/sequences.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { CloudflareSender, ResendSender } from "../lib/email-sender";
import { setWebhookConfig } from "../lib/webhook-config";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestUser,
  getDb,
} from "./helpers";

function buildRawEmail(opts: {
  from: string;
  to: string;
  subject?: string;
  messageId?: string;
  text?: string;
  extraHeaders?: string[];
  attachment?: {
    filename: string;
    contentType: string;
    content: string;
  };
}): string {
  const headers = [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject ?? "Test subject"}`,
  ];
  if (opts.messageId) headers.push(`Message-ID: ${opts.messageId}`);
  for (const h of opts.extraHeaders ?? []) headers.push(h);

  if (!opts.attachment) {
    return [
      ...headers,
      "Content-Type: text/plain; charset=utf-8",
      "",
      opts.text ?? "plain body",
    ].join("\r\n");
  }

  const boundary = "bnd-inbox-rule";
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    opts.text ?? "plain body",
    `--${boundary}`,
    `Content-Type: ${opts.attachment.contentType}; name="${opts.attachment.filename}"`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${opts.attachment.filename}"`,
    "",
    btoa(opts.attachment.content),
    `--${boundary}--`,
  ].join("\r\n");
}

function fakeMessage(
  raw: string,
  from: string,
  to: string,
  envelopeHeaders?: Record<string, string>,
) {
  const bytes = new TextEncoder().encode(raw);
  const setReject = vi.fn();
  return {
    message: {
      raw: new Response(bytes).body!,
      from,
      to,
      headers: new Headers(envelopeHeaders),
      rawSize: bytes.byteLength,
      setReject,
      forward: vi.fn(),
      reply: vi.fn(),
    } as unknown as ForwardableEmailMessage,
    setReject,
  };
}

function fakeCtx(calls: Promise<unknown>[]): ExecutionContext {
  return {
    waitUntil: (p: Promise<unknown>) => {
      calls.push(p);
    },
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;
}

function envWithOverrides(overrides: Record<string, unknown>) {
  return new Proxy(env as object, {
    get: (target, key) =>
      Object.prototype.hasOwnProperty.call(overrides, key)
        ? overrides[key as string]
        : Reflect.get(target, key),
  }) as unknown as CloudflareBindings;
}

async function seedRule(opts: {
  id: string;
  pattern: string;
  matchType: "exact" | "prefix";
  action: "drop" | "auto_read";
  note?: string | null;
}) {
  const now = Math.floor(Date.now() / 1000);
  await getDb()
    .insert(inboxRules)
    .values({
      id: opts.id,
      pattern: opts.pattern,
      matchType: opts.matchType,
      action: opts.action,
      note: opts.note ?? null,
      createdAt: now,
      updatedAt: now,
    });
}

const AUTH_PASS =
  "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=example.com";

describe("validateInboxRulePattern", () => {
  it("normalizes valid exact addresses and rejects malformed ones", () => {
    expect(
      validateInboxRulePattern("exact", "  Alerts@Sub.Example.COM "),
    ).toEqual({
      ok: true,
      pattern: "alerts@sub.example.com",
    });
    expect(validateInboxRulePattern("exact", "not-an-email").ok).toBe(false);
    expect(validateInboxRulePattern("exact", "a@b").ok).toBe(false);
    expect(validateInboxRulePattern("exact", "a b@example.com").ok).toBe(false);
    expect(validateInboxRulePattern("exact", "a@.example.com").ok).toBe(false);
    expect(validateInboxRulePattern("exact", "a@example..com").ok).toBe(false);
    expect(validateInboxRulePattern("exact", "a@example.com.").ok).toBe(false);
  });

  it("normalizes valid prefixes and rejects unsafe or invalid prefixes", () => {
    expect(validateInboxRulePattern("prefix", "  TEST- ")).toEqual({
      ok: true,
      pattern: "test-",
    });
    expect(validateInboxRulePattern("prefix", "DMARC@")).toEqual({
      ok: true,
      pattern: "dmarc@",
    });
    expect(validateInboxRulePattern("prefix", "no-reply@")).toEqual({
      ok: true,
      pattern: "no-reply@",
    });
    expect(validateInboxRulePattern("prefix", "a").ok).toBe(false);
    expect(validateInboxRulePattern("prefix", "@example.com").ok).toBe(false);
    expect(validateInboxRulePattern("prefix", "test @").ok).toBe(false);
    expect(validateInboxRulePattern("prefix", "a@b@c").ok).toBe(false);
  });
});

describe("resolveMatchingRule precedence", () => {
  it("prefers exact over prefix regardless of order or action", () => {
    const rules = [
      {
        pattern: "test-",
        matchType: "prefix" as const,
        action: "drop" as const,
      },
      {
        pattern: "test-keep@example.com",
        matchType: "exact" as const,
        action: "auto_read" as const,
      },
    ];
    expect(resolveMatchingRule("TEST-KEEP@EXAMPLE.COM", rules)).toEqual(
      rules[1],
    );
    expect(resolveMatchingRule("test-other@example.com", rules)).toEqual(
      rules[0],
    );
    expect(resolveMatchingRule("support@example.com", rules)).toBeNull();
  });

  it("prefers the longest prefix when multiple prefixes match", () => {
    const rules = [
      { pattern: "no-", matchType: "prefix" as const, action: "drop" as const },
      {
        pattern: "no-reply@",
        matchType: "prefix" as const,
        action: "auto_read" as const,
      },
    ];
    expect(resolveMatchingRule("no-reply@example.com", rules)).toEqual(
      rules[1],
    );
    expect(resolveMatchingRule("no-spam@example.com", rules)).toEqual(rules[0]);
  });
});

describe("inbox rules in email-handler", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drop rule ignores inbound mail silently in handleEmail without setReject, D1, R2, AI, notifications, webhook or forward", async () => {
    await createTestUser({ role: "admin" });
    await seedRule({
      id: "r-drop-prefix",
      pattern: "test-",
      matchType: "prefix",
      action: "drop",
    });

    // Configure forwardTo + webhook so we prove none of them fire.
    const now = Math.floor(Date.now() / 1000);
    await getDb().insert(senderIdentities).values({
      email: "test-probe@example.com",
      forwardTo: "owner@example.org",
      createdAt: now,
      updatedAt: now,
    });
    await setWebhookConfig(
      getDb(),
      { url: "https://hooks.example.com/inbound", secret: null },
      "u1",
    );

    const aiRun = vi.fn();
    const doFetch = vi.fn();
    const r2Put = vi.fn();
    const emailSend = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const customEnv = envWithOverrides({
      AI: { run: aiRun },
      NOTIFICATIONS_HUB: {
        idFromName: () => "hub-id",
        get: () => ({ fetch: doFetch }),
      },
      R2: { put: r2Put, delete: vi.fn() },
      EMAIL: { send: emailSend },
    });

    const raw = buildRawEmail({
      from: "scanner@example.net",
      to: "TEST-PROBE@EXAMPLE.COM",
      subject: "Noise",
      messageId: "<drop-1@example.net>",
      attachment: {
        filename: "report.txt",
        contentType: "text/plain",
        content: "payload",
      },
    });
    const { message, setReject } = fakeMessage(
      raw,
      "scanner@example.net",
      "TEST-PROBE@EXAMPLE.COM",
    );
    const waitUntilCalls: Promise<unknown>[] = [];

    await handleEmail(message, customEnv, fakeCtx(waitUntilCalls));
    await Promise.allSettled(waitUntilCalls);

    expect(setReject).not.toHaveBeenCalled();
    expect(await getDb().select().from(emails)).toHaveLength(0);
    expect(await getDb().select().from(people)).toHaveLength(0);
    expect(await getDb().select().from(spamEmails)).toHaveLength(0);
    expect(await getDb().select().from(attachments)).toHaveLength(0);
    expect(r2Put).not.toHaveBeenCalled();
    expect(aiRun).not.toHaveBeenCalled();
    expect(doFetch).not.toHaveBeenCalled();
    expect(emailSend).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(waitUntilCalls).toHaveLength(0);
  });

  it("ingestParsedEmail returns { status: 'ignored' } directly for exact drop rule", async () => {
    await seedRule({
      id: "r-drop-exact",
      pattern: "discard@example.com",
      matchType: "exact",
      action: "drop",
    });

    const raw = buildRawEmail({
      from: "sender@example.net",
      to: "DISCARD@example.com",
      messageId: "<drop-2@example.net>",
    });
    const parsed = await parseRaw(new TextEncoder().encode(raw).buffer, {
      from: "sender@example.net",
      to: "DISCARD@example.com",
    });

    const outcome = await ingestParsedEmail(
      getDb(),
      parsed,
      env as unknown as CloudflareBindings,
      fakeCtx([]),
    );
    expect(outcome).toEqual({ status: "ignored" });
    expect(await getDb().select().from(emails)).toHaveLength(0);
    expect(await getDb().select().from(people)).toHaveLength(0);
  });

  it("auto_read stores email already read with attachments, skips AI, unreadCount, DO push, webhook, forwardTo and sequence cancel", async () => {
    await createTestUser({ role: "admin" });
    await seedRule({
      id: "r-auto-read",
      pattern: "dmarc@",
      matchType: "prefix",
      action: "auto_read",
    });

    const now = Math.floor(Date.now() / 1000);
    await getDb().insert(senderIdentities).values({
      email: "dmarc@example.com",
      forwardTo: "owner@example.org",
      createdAt: now,
      updatedAt: now,
    });
    await setWebhookConfig(
      getDb(),
      { url: "https://hooks.example.com/inbound", secret: null },
      "u1",
    );

    // Existing person with 1 unread email and an active sequence enrollment.
    await getDb()
      .insert(people)
      .values({
        id: "p-reporter",
        email: "reporter@example.com",
        name: "Reporter",
        lastEmailAt: now - 100,
        unreadCount: 1,
        totalCount: 1,
        createdAt: now - 100,
        updatedAt: now - 100,
      });
    await getDb().insert(sequences).values({
      id: "seq-1",
      name: "Follow-up",
      steps: "[]",
      createdAt: now,
      updatedAt: now,
    });
    await getDb().insert(sequenceEnrollments).values({
      id: "enr-1",
      sequenceId: "seq-1",
      personId: "p-reporter",
      status: "active",
      variables: "{}",
      fromAddress: "support@example.com",
      enrolledAt: now,
    });

    const aiRun = vi.fn();
    const doFetch = vi.fn();
    const emailSend = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const customEnv = envWithOverrides({
      AI: { run: aiRun },
      NOTIFICATIONS_HUB: {
        idFromName: () => "hub-id",
        get: () => ({ fetch: doFetch }),
      },
      EMAIL: { send: emailSend },
    });

    const raw = buildRawEmail({
      from: "Reporter <reporter@example.com>",
      to: "dmarc@example.com",
      subject: "DMARC aggregate digest",
      messageId: "<dmarc-1@example.com>",
      text: "Unique searchable report token alpha9942",
      extraHeaders: [AUTH_PASS],
      attachment: {
        filename: "report.xml",
        contentType: "application/xml",
        content: "<feedback/>",
      },
    });
    const { message, setReject } = fakeMessage(
      raw,
      "reporter@example.com",
      "dmarc@example.com",
    );
    const waitUntilCalls: Promise<unknown>[] = [];

    await handleEmail(message, customEnv, fakeCtx(waitUntilCalls));
    await Promise.allSettled(waitUntilCalls);

    expect(setReject).not.toHaveBeenCalled();
    expect(aiRun).not.toHaveBeenCalled();
    expect(doFetch).not.toHaveBeenCalled();
    expect(emailSend).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(waitUntilCalls).toHaveLength(0);

    const storedEmails = await getDb().select().from(emails);
    expect(storedEmails).toHaveLength(1);
    expect(storedEmails[0].recipient).toBe("dmarc@example.com");
    expect(storedEmails[0].isRead).toBe(1);

    const storedAttachments = await getDb().select().from(attachments);
    expect(storedAttachments).toHaveLength(1);
    expect(storedAttachments[0].filename).toBe("report.xml");

    const [person] = await getDb()
      .select()
      .from(people)
      .where(eq(people.id, "p-reporter"));
    // unreadCount preserved (1 -> 1), totalCount incremented (1 -> 2).
    expect(person.unreadCount).toBe(1);
    expect(person.totalCount).toBe(2);

    // Active sequence was NOT cancelled by the silent auto_read inbox.
    const [enrollment] = await getDb()
      .select()
      .from(sequenceEnrollments)
      .where(eq(sequenceEnrollments.id, "enr-1"));
    expect(enrollment.status).toBe("active");
  });

  it("auto_read still quarantines senders on the explicit blocklist without calling AI", async () => {
    await seedRule({
      id: "r-auto-exact",
      pattern: "billing@sub.example.com",
      matchType: "exact",
      action: "auto_read",
    });
    const now = Math.floor(Date.now() / 1000);
    await getDb().insert(blocklist).values({
      id: "blk-1",
      type: "email",
      value: "blocked@spammer.example",
      createdAt: now,
    });

    const aiRun = vi.fn();
    const customEnv = envWithOverrides({ AI: { run: aiRun } });
    const raw = buildRawEmail({
      from: "blocked@spammer.example",
      to: "billing@sub.example.com",
      messageId: "<blk-1@spammer.example>",
    });
    const parsed = await parseRaw(new TextEncoder().encode(raw).buffer, {
      from: "blocked@spammer.example",
      to: "billing@sub.example.com",
    });

    const outcome = await ingestParsedEmail(
      getDb(),
      parsed,
      customEnv,
      fakeCtx([]),
    );
    expect(outcome.status).toBe("spam");
    expect(aiRun).not.toHaveBeenCalled();
    expect(await getDb().select().from(emails)).toHaveLength(0);
    expect(await getDb().select().from(spamEmails)).toHaveLength(1);
  });

  it("does not inflate /api/stats or /api/people/grouped unread counters for auto_read emails while keeping them searchable", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    await seedRule({
      id: "r-auto-invoices",
      pattern: "invoices@sub.example.com",
      matchType: "exact",
      action: "auto_read",
    });

    // Deliver 1 auto_read email and 1 normal email.
    const autoRaw = buildRawEmail({
      from: "robot@vendor.example",
      to: "invoices@sub.example.com",
      subject: "Invoice #9001",
      text: "Receipt zeta8811",
      messageId: "<inv-9001@vendor.example>",
    });
    const normalRaw = buildRawEmail({
      from: "customer@client.example",
      to: "support@example.com",
      subject: "Need help",
      text: "Hello support",
      messageId: "<help-1@client.example>",
    });

    await ingestParsedEmail(
      getDb(),
      await parseRaw(new TextEncoder().encode(autoRaw).buffer, {
        from: "robot@vendor.example",
        to: "invoices@sub.example.com",
      }),
      env as unknown as CloudflareBindings,
      fakeCtx([]),
    );
    await ingestParsedEmail(
      getDb(),
      await parseRaw(new TextEncoder().encode(normalRaw).buffer, {
        from: "customer@client.example",
        to: "support@example.com",
      }),
      env as unknown as CloudflareBindings,
      fakeCtx([]),
    );

    const statsRes = await authFetch("/api/stats", { apiKey });
    expect(statsRes.status).toBe(200);
    const stats = (await statsRes.json()) as {
      totalEmails: number;
      unreadCount: number;
      inboxes: Array<{ email: string; total: number; naoLidas: number }>;
    };
    expect(stats.totalEmails).toBe(2);
    expect(stats.unreadCount).toBe(1);
    const invBox = stats.inboxes.find(
      (i) => i.email === "invoices@sub.example.com",
    );
    const supBox = stats.inboxes.find((i) => i.email === "support@example.com");
    expect(invBox).toMatchObject({ total: 1, naoLidas: 0 });
    expect(supBox).toMatchObject({ total: 1, naoLidas: 1 });

    // /api/people/grouped aggregates must only count the normal unread email.
    const groupedRes = await authFetch("/api/people/grouped", { apiKey });
    expect(groupedRes.status).toBe(200);
    const grouped = (await groupedRes.json()) as {
      data: Array<{ email?: string; unreadCount: number; totalCount: number }>;
      aggregates: { unreadRowCount: number; totalUnreadEmails: number };
    };
    expect(grouped.aggregates.unreadRowCount).toBe(1);
    expect(grouped.aggregates.totalUnreadEmails).toBe(1);
    const vendorRow = grouped.data.find(
      (r) => r.email === "robot@vendor.example",
    );
    expect(vendorRow).toMatchObject({ unreadCount: 0, totalCount: 1 });

    // ?unread=1 excludes the auto_read-only sender.
    const unreadOnlyRes = await authFetch("/api/people/grouped?unread=1", {
      apiKey,
    });
    const unreadOnly = (await unreadOnlyRes.json()) as {
      data: Array<{ email?: string }>;
    };
    expect(unreadOnly.data.map((r) => r.email)).toEqual([
      "customer@client.example",
    ]);

    // Full-text search still finds the auto_read email.
    const searchRes = await authFetch("/api/people/grouped?q=zeta8811", {
      apiKey,
    });
    const searched = (await searchRes.json()) as {
      data: Array<{ email?: string }>;
    };
    expect(searched.data.map((r) => r.email)).toEqual(["robot@vendor.example"]);
  });

  it("applies exact auto_read override over prefix drop rule", async () => {
    await seedRule({
      id: "r-prefix-drop",
      pattern: "test-",
      matchType: "prefix",
      action: "drop",
    });
    await seedRule({
      id: "r-exact-read",
      pattern: "test-keep@example.com",
      matchType: "exact",
      action: "auto_read",
    });

    const keptRaw = buildRawEmail({
      from: "qa@example.org",
      to: "test-keep@example.com",
      messageId: "<keep-1@example.org>",
    });
    const droppedRaw = buildRawEmail({
      from: "qa@example.org",
      to: "test-noise@example.com",
      messageId: "<noise-1@example.org>",
    });

    const keptOutcome = await ingestParsedEmail(
      getDb(),
      await parseRaw(new TextEncoder().encode(keptRaw).buffer, {
        from: "qa@example.org",
        to: "test-keep@example.com",
      }),
      env as unknown as CloudflareBindings,
      fakeCtx([]),
    );
    const droppedOutcome = await ingestParsedEmail(
      getDb(),
      await parseRaw(new TextEncoder().encode(droppedRaw).buffer, {
        from: "qa@example.org",
        to: "test-noise@example.com",
      }),
      env as unknown as CloudflareBindings,
      fakeCtx([]),
    );

    expect(keptOutcome.status).toBe("stored");
    expect(droppedOutcome).toEqual({ status: "ignored" });

    const rows = await getDb().select().from(emails);
    expect(rows).toHaveLength(1);
    expect(rows[0].recipient).toBe("test-keep@example.com");
    expect(rows[0].isRead).toBe(1);
  });

  it("deduplicates repeated deliveries to an auto_read inbox without cancelling sequences or inflating counts", async () => {
    await seedRule({
      id: "r-auto-dup",
      pattern: "no-reply@",
      matchType: "prefix",
      action: "auto_read",
    });

    const raw = buildRawEmail({
      from: "system@example.com",
      to: "no-reply@example.com",
      messageId: "<dup-auto-1@example.com>",
      extraHeaders: [AUTH_PASS],
    });
    const parsed1 = await parseRaw(new TextEncoder().encode(raw).buffer, {
      from: "system@example.com",
      to: "no-reply@example.com",
    });
    const first = await ingestParsedEmail(
      getDb(),
      parsed1,
      env as unknown as CloudflareBindings,
      fakeCtx([]),
    );
    expect(first.status).toBe("stored");

    const parsed2 = await parseRaw(new TextEncoder().encode(raw).buffer, {
      from: "system@example.com",
      to: "no-reply@example.com",
    });
    const second = await ingestParsedEmail(
      getDb(),
      parsed2,
      env as unknown as CloudflareBindings,
      fakeCtx([]),
    );
    expect(second.status).toBe("duplicate");

    const storedEmails = await getDb().select().from(emails);
    expect(storedEmails).toHaveLength(1);
    expect(storedEmails[0].isRead).toBe(1);

    const [person] = await getDb().select().from(people);
    expect(person.unreadCount).toBe(0);
    expect(person.totalCount).toBe(1);
  });

  it("leaves non-matching normal inboxes unaffected when rules are configured", async () => {
    await seedRule({
      id: "r-drop-1",
      pattern: "test-",
      matchType: "prefix",
      action: "drop",
    });
    await seedRule({
      id: "r-auto-1",
      pattern: "dmarc@",
      matchType: "prefix",
      action: "auto_read",
    });

    const raw = buildRawEmail({
      from: "partner@example.org",
      to: "newsletters@example.com",
      subject: "Weekly digest",
      messageId: "<normal-1@example.org>",
    });
    const { message, setReject } = fakeMessage(
      raw,
      "partner@example.org",
      "newsletters@example.com",
    );
    const waitUntilCalls: Promise<unknown>[] = [];

    await handleEmail(
      message,
      env as unknown as CloudflareBindings,
      fakeCtx(waitUntilCalls),
    );
    await Promise.allSettled(waitUntilCalls);

    expect(setReject).not.toHaveBeenCalled();
    const rows = await getDb().select().from(emails);
    expect(rows).toHaveLength(1);
    expect(rows[0].recipient).toBe("newsletters@example.com");
    expect(rows[0].isRead).toBe(0);

    const [person] = await getDb().select().from(people);
    expect(person.unreadCount).toBe(1);
    expect(person.totalCount).toBe(1);
    // Live side effects (DO fan-out) were scheduled for normal mail.
    expect(waitUntilCalls.length).toBeGreaterThan(0);
  });

  it("prevents an unknown spammer from poisoning sender history via an auto_read inbox", async () => {
    await createTestUser({ role: "admin" });
    await seedRule({
      id: "r-auto-noreply",
      pattern: "no-reply@",
      matchType: "prefix",
      action: "auto_read",
    });

    const aiRun = vi.fn().mockResolvedValue({
      response: JSON.stringify({
        categoria: "prospeccao",
        confianca: 0.96,
        motivo: "Prospeccao comercial fria",
      }),
    });
    const doFetch = vi.fn();
    const customEnv = envWithOverrides({
      AI: { run: aiRun },
      NOTIFICATIONS_HUB: {
        idFromName: () => "hub-id",
        get: () => ({ fetch: doFetch }),
      },
    });

    // Step 1: Brand-new DMARC-pass spammer emails the auto_read inbox first.
    const spamAuth =
      "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=agency.example";
    const step1Raw = buildRawEmail({
      from: "pitch@agency.example",
      to: "no-reply@example.com",
      subject: "Boost your SEO today",
      text: "Generic cold outreach offer",
      messageId: "<spam-step1@agency.example>",
      extraHeaders: [spamAuth],
    });
    const wait1: Promise<unknown>[] = [];
    await handleEmail(
      fakeMessage(step1Raw, "pitch@agency.example", "no-reply@example.com")
        .message,
      customEnv,
      fakeCtx(wait1),
    );
    await Promise.allSettled(wait1);

    expect(aiRun).toHaveBeenCalledTimes(1);
    expect(await getDb().select().from(emails)).toHaveLength(0);
    expect(await getDb().select().from(people)).toHaveLength(0);
    const spamAfter1 = await getDb().select().from(spamEmails);
    expect(spamAfter1).toHaveLength(1);
    expect(spamAfter1[0].category).toBe("prospeccao");

    // Step 2: Same sender emails a normal inbox; must be quarantined as repeat
    // spammer (reincidente) without running AI again and without pushing.
    const step2Raw = buildRawEmail({
      from: "pitch@agency.example",
      to: "contact@example.com",
      subject: "Boost your SEO today",
      text: "Generic cold outreach offer",
      messageId: "<spam-step2@agency.example>",
      extraHeaders: [spamAuth],
    });
    const wait2: Promise<unknown>[] = [];
    await handleEmail(
      fakeMessage(step2Raw, "pitch@agency.example", "contact@example.com")
        .message,
      customEnv,
      fakeCtx(wait2),
    );
    await Promise.allSettled(wait2);

    expect(aiRun).toHaveBeenCalledTimes(1);
    expect(await getDb().select().from(emails)).toHaveLength(0);
    expect(await getDb().select().from(people)).toHaveLength(0);
    const spamAfter2 = await getDb().select().from(spamEmails);
    expect(spamAfter2).toHaveLength(2);
    expect(spamAfter2.map((s) => s.category)).toContain("reincidente");
    expect(doFetch).not.toHaveBeenCalled();
  });

  it("checks AI once for a new legitimate sender on auto_read, then skips AI via history on subsequent DMARC-pass mail", async () => {
    await seedRule({
      id: "r-auto-dmarc",
      pattern: "dmarc@",
      matchType: "prefix",
      action: "auto_read",
    });

    const aiRun = vi.fn().mockResolvedValue({
      response: JSON.stringify({
        categoria: "legitimo",
        confianca: 0.99,
        motivo: "Relatorio DMARC automatizado",
      }),
    });
    const customEnv = envWithOverrides({ AI: { run: aiRun } });

    const raw1 = buildRawEmail({
      from: "agg@example.com",
      to: "dmarc@example.com",
      subject: "Report #1",
      messageId: "<agg-1@example.com>",
      extraHeaders: [AUTH_PASS],
    });
    const raw2 = buildRawEmail({
      from: "agg@example.com",
      to: "dmarc@example.com",
      subject: "Report #2",
      messageId: "<agg-2@example.com>",
      extraHeaders: [AUTH_PASS],
    });

    await handleEmail(
      fakeMessage(raw1, "agg@example.com", "dmarc@example.com").message,
      customEnv,
      fakeCtx([]),
    );
    await handleEmail(
      fakeMessage(raw2, "agg@example.com", "dmarc@example.com").message,
      customEnv,
      fakeCtx([]),
    );

    expect(aiRun).toHaveBeenCalledTimes(1);
    const rows = await getDb().select().from(emails);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.isRead === 1)).toBe(true);
    const [person] = await getDb().select().from(people);
    expect(person.unreadCount).toBe(0);
    expect(person.totalCount).toBe(2);
  });

  it("drop rule with populated envelope headers short-circuits before reading message.raw when no reply+ reference exists", async () => {
    await seedRule({
      id: "r-drop-fast",
      pattern: "test-",
      matchType: "prefix",
      action: "drop",
    });

    const rawGetter = vi.fn(() => {
      throw new Error("message.raw must not be read on fast drop");
    });
    const setReject = vi.fn();
    const message = {
      from: "scanner@example.net",
      to: "test-fast@example.com",
      headers: new Headers({
        from: "scanner@example.net",
        to: "test-fast@example.com",
        subject: "Noise",
      }),
      rawSize: 128,
      setReject,
      forward: vi.fn(),
      reply: vi.fn(),
    } as unknown as ForwardableEmailMessage;
    Object.defineProperty(message, "raw", { get: rawGetter });

    await handleEmail(
      message,
      env as unknown as CloudflareBindings,
      fakeCtx([]),
    );

    expect(rawGetter).not.toHaveBeenCalled();
    expect(setReject).not.toHaveBeenCalled();
    expect(await getDb().select().from(emails)).toHaveLength(0);
  });

  it("allows forwarded-reply relays via References even when the inbox has an exact or prefix drop rule, while still dropping spoofed references", async () => {
    const inbox = "support@example.com";
    const owner = "owner@example.org";
    const customer = "customer@example.net";
    const now = Math.floor(Date.now() / 1000);

    await getDb().insert(senderIdentities).values({
      email: inbox,
      displayName: "Support",
      outboundProvider: "cloudflare",
      forwardTo: owner,
      createdAt: now,
      updatedAt: now,
    });

    vi.spyOn(ResendSender.prototype, "send").mockResolvedValue({
      id: null,
      error: {
        message: "Domain not verified",
        transient: false,
      },
    });
    const cfSend = vi
      .spyOn(CloudflareSender.prototype, "send")
      .mockResolvedValue({ id: "provider-id", error: null });

    const relayEnv = envWithOverrides({
      EMAIL: {} as SendEmail,
      EMAIL_PROVIDER_ROUTING: "identity",
    });

    // Deliver an original customer message before any drop rule exists so a
    // signed forward-reply alias is issued.
    const customerAuth =
      "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.net";
    const origRaw = buildRawEmail({
      from: customer,
      to: inbox,
      subject: "Need order help",
      messageId: "<orig-1@example.net>",
      extraHeaders: [customerAuth],
    });
    const origWait: Promise<unknown>[] = [];
    await handleEmail(
      fakeMessage(origRaw, customer, inbox, {
        from: customer,
        to: inbox,
        subject: "Need order help",
      }).message,
      relayEnv,
      fakeCtx(origWait),
    );
    await Promise.all(origWait);
    const replyAddress = cfSend.mock.calls[0]?.[0]?.headers?.["Reply-To"];
    expect(replyAddress).toMatch(/^reply\+/);
    cfSend.mockClear();

    // 1. Exact drop rule on support@example.com + reply with References in
    // envelope headers must still relay to the customer.
    await seedRule({
      id: "r-drop-exact-support",
      pattern: inbox,
      matchType: "exact",
      action: "drop",
    });

    const ownerAuth =
      "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.org";
    const reply1Raw = buildRawEmail({
      from: owner,
      to: inbox,
      subject: "Re: Need order help",
      messageId: "<owner-reply-1@example.org>",
      text: "Handled via exact rule test.",
      extraHeaders: [
        ownerAuth,
        "In-Reply-To: <provider-id@ses.example>",
        `References: <${replyAddress}> <provider-id@ses.example>`,
      ],
    });
    const reply1 = fakeMessage(reply1Raw, owner, inbox, {
      from: owner,
      to: inbox,
      "in-reply-to": "<provider-id@ses.example>",
      references: `<${replyAddress}> <provider-id@ses.example>`,
    });
    const waitReply1: Promise<unknown>[] = [];
    await handleEmail(reply1.message, relayEnv, fakeCtx(waitReply1));
    await Promise.all(waitReply1);

    expect(reply1.setReject).not.toHaveBeenCalled();
    expect(cfSend).toHaveBeenCalledTimes(1);
    expect(cfSend.mock.calls[0][0].to).toBe(customer);
    expect(await getDb().select().from(sentEmails)).toHaveLength(1);
    expect(await getDb().select().from(emails)).toHaveLength(1);
    cfSend.mockClear();

    // 2. Prefix drop rule ("support@") + raw-only References (empty envelope
    // Headers) must also relay cleanly.
    await getDb()
      .delete(inboxRules)
      .where(eq(inboxRules.id, "r-drop-exact-support"));
    await seedRule({
      id: "r-drop-prefix-support",
      pattern: "support@",
      matchType: "prefix",
      action: "drop",
    });

    const reply2Raw = buildRawEmail({
      from: owner,
      to: inbox,
      subject: "Re: Need order help",
      messageId: "<owner-reply-2@example.org>",
      text: "Handled via prefix rule test.",
      extraHeaders: [
        ownerAuth,
        `References: <${replyAddress}> <provider-id@ses.example>`,
      ],
    });
    const reply2 = fakeMessage(reply2Raw, owner, inbox);
    const waitReply2: Promise<unknown>[] = [];
    await handleEmail(reply2.message, relayEnv, fakeCtx(waitReply2));
    await Promise.all(waitReply2);

    expect(reply2.setReject).not.toHaveBeenCalled();
    expect(cfSend).toHaveBeenCalledTimes(1);
    expect(cfSend.mock.calls[0][0].to).toBe(customer);
    expect(await getDb().select().from(sentEmails)).toHaveLength(2);
    expect(await getDb().select().from(emails)).toHaveLength(1);
    cfSend.mockClear();

    // 3. Spoofed <reply+...> header from an outsider still fails forward-reply
    // verification and falls through to the drop rule silently (no DB write, no
    // relay, no setReject).
    const spoofRef =
      "<reply+012345678901234567890.00000000000000000000000000000000@example.com>";
    const spoofRaw = buildRawEmail({
      from: "attacker@example.net",
      to: inbox,
      subject: "Spoofed ref",
      messageId: "<spoof-1@example.net>",
      extraHeaders: [`References: ${spoofRef}`],
    });
    const spoof = fakeMessage(spoofRaw, "attacker@example.net", inbox, {
      from: "attacker@example.net",
      to: inbox,
      references: spoofRef,
    });
    const waitSpoof: Promise<unknown>[] = [];
    await handleEmail(spoof.message, relayEnv, fakeCtx(waitSpoof));
    await Promise.all(waitSpoof);

    expect(spoof.setReject).not.toHaveBeenCalled();
    expect(cfSend).not.toHaveBeenCalled();
    expect(await getDb().select().from(sentEmails)).toHaveLength(2);
    expect(await getDb().select().from(emails)).toHaveLength(1);
  });
});
