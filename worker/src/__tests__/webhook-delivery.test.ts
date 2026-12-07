import { describe, expect, it, vi } from "vitest";
import {
  buildWebhookPayload,
  extractWebhookCfAccess,
  isCfAccessHostAllowed,
  parseWebhookCfAccessAllowedHosts,
  sendWebhook,
  type WebhookCfAccessConfig,
} from "../lib/webhook-delivery";
import { signWebhookBody } from "../lib/webhook-signature";

describe("buildWebhookPayload", () => {
  it("builds the documented shape, slices preview, defaults subject", () => {
    const p = buildWebhookPayload({
      emailId: "abc123",
      receivedAt: 1717459200,
      inbox: "support@d.com",
      fromAddress: "jane@example.com",
      fromName: "Jane",
      subject: null,
      bodyText: "x".repeat(500),
      conversationId: "conv1",
      attachments: [{ filename: "a.png", contentType: "image/png", size: 10 }],
      auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
      baseUrl: "https://mail.d.com/",
    });
    expect(p.event).toBe("message.received");
    expect(p.id).toBe("abc123");
    expect(p.subject).toBe("");
    expect(p.from).toEqual({ address: "jane@example.com", name: "Jane" });
    expect(p.textPreview.length).toBe(280);
    expect(p.url).toBe("https://mail.d.com/m/abc123");
    expect(p.attachments).toEqual([
      { filename: "a.png", contentType: "image/png", size: 10 },
    ]);
  });
});

describe("sendWebhook", () => {
  const payload = buildWebhookPayload({
    emailId: "abc123",
    receivedAt: 1717459200,
    inbox: "support@d.com",
    fromAddress: "jane@example.com",
    fromName: null,
    subject: "Hi",
    bodyText: "hello",
    conversationId: "conv1",
    attachments: [],
    auth: { spf: null, dkim: null, dmarc: null },
    baseUrl: "https://mail.d.com",
  });

  it("POSTs JSON and signs the body when a secret is set", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const result = await sendWebhook(
      { url: "https://hook.d.com", secret: "shh" },
      payload,
      fetchImpl,
    );
    expect(result).toEqual({ ok: true, status: 200 });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://hook.d.com");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    const headers = new Headers(init?.headers);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("X-SaaSMail-Event")).toBe("message.received");
    const expectedSig = await signWebhookBody(init?.body as string, "shh");
    expect(headers.get("X-SaaSMail-Signature")).toBe(expectedSig);
  });

  it("omits the signature header when no secret", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 204 }));
    const result = await sendWebhook(
      { url: "https://hook.d.com", secret: null },
      payload,
      fetchImpl,
    );
    expect(result).toEqual({ ok: true, status: 204 });
    const headers = new Headers(fetchImpl.mock.calls[0][1]?.headers);
    expect(headers.has("X-SaaSMail-Signature")).toBe(false);
  });

  it("treats a redirect as a failed delivery instead of following it", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 307,
        headers: { Location: "https://elsewhere.example" },
      }),
    );
    const result = await sendWebhook(
      { url: "https://hook.d.com", secret: "shh" },
      payload,
      fetchImpl,
    );
    expect(result).toEqual({ ok: false, status: 307 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns ok:false with the error message when fetch throws", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("boom"));
    const result = await sendWebhook(
      { url: "https://hook.d.com", secret: null },
      payload,
      fetchImpl,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("boom");
  });

  it("reports ok:false for non-2xx without throwing", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("nope", { status: 500 }));
    const result = await sendWebhook(
      { url: "https://hook.d.com", secret: null },
      payload,
      fetchImpl,
    );
    expect(result).toEqual({ ok: false, status: 500 });
  });

  it("sends Authorization: Bearer when bearerToken is configured and omits it otherwise", async () => {
    const fetchWithBearer = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 202 }));
    const res = await sendWebhook(
      {
        url: "https://hook.d.com/trigger/",
        secret: "shh",
        bearerToken: "tok_secret_123",
      },
      payload,
      fetchWithBearer,
    );
    expect(res).toEqual({ ok: true, status: 202 });
    const headers = new Headers(fetchWithBearer.mock.calls[0][1]?.headers);
    expect(headers.get("Authorization")).toBe("Bearer tok_secret_123");
    expect(headers.get("X-SaaSMail-Signature")).toMatch(
      /^sha256=[0-9a-f]{64}$/,
    );
    expect(headers.has("CF-Access-Client-Id")).toBe(false);
    expect(headers.has("CF-Access-Client-Secret")).toBe(false);

    const fetchWithoutBearer = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    await sendWebhook(
      { url: "https://hook.d.com", secret: null, bearerToken: null },
      payload,
      fetchWithoutBearer,
    );
    const plainHeaders = new Headers(
      fetchWithoutBearer.mock.calls[0][1]?.headers,
    );
    expect(plainHeaders.has("Authorization")).toBe(false);
  });

  it("attaches CF-Access headers only for allowlisted HTTPS hosts", async () => {
    const cfAccess: WebhookCfAccessConfig = {
      clientId: "cid-123.access",
      clientSecret: "csec-456",
      allowedHosts: ["hooks.example.com", "*.internal.example.org"],
    };

    // Allowed exact host + Bearer + signature -> 202 Accepted
    const okExact = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 202 }));
    const res1 = await sendWebhook(
      {
        url: "https://hooks.example.com/trigger/",
        secret: "sigsec",
        bearerToken: "tok_abc",
      },
      payload,
      okExact,
      cfAccess,
    );
    expect(res1).toEqual({ ok: true, status: 202 });
    const h1 = new Headers(okExact.mock.calls[0][1]?.headers);
    expect(h1.get("CF-Access-Client-Id")).toBe("cid-123.access");
    expect(h1.get("CF-Access-Client-Secret")).toBe("csec-456");
    expect(h1.get("Authorization")).toBe("Bearer tok_abc");
    expect(h1.get("X-SaaSMail-Signature")).toMatch(/^sha256=/);

    // Allowed wildcard subdomain on standard HTTPS (implicit and explicit :443)
    const okSub = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 202 }));
    await sendWebhook(
      {
        url: "https://app.internal.example.org/hook",
        secret: null,
        bearerToken: "tok_abc",
      },
      payload,
      okSub,
      cfAccess,
    );
    const h2 = new Headers(okSub.mock.calls[0][1]?.headers);
    expect(h2.get("CF-Access-Client-Id")).toBe("cid-123.access");
    expect(h2.get("CF-Access-Client-Secret")).toBe("csec-456");

    const okExplicit443 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 202 }));
    await sendWebhook(
      {
        url: "https://hooks.example.com:443/trigger/",
        secret: null,
        bearerToken: "tok_abc",
      },
      payload,
      okExplicit443,
      cfAccess,
    );
    const h443 = new Headers(okExplicit443.mock.calls[0][1]?.headers);
    expect(h443.get("CF-Access-Client-Id")).toBe("cid-123.access");
    expect(h443.get("CF-Access-Client-Secret")).toBe("csec-456");

    // Disallowed third-party host, suffix-spoofing host, non-standard port, and plain HTTP -> NEVER leak CF-Access headers
    for (const blockedUrl of [
      "https://third-party.attacker.test/hook",
      "https://hooks.example.com.attacker.test/hook",
      "https://evil-internal.example.org/hook",
      "https://internal.example.org/hook",
      "https://hooks.example.com:8443/trigger/",
      "https://app.internal.example.org:8443/hook",
      "http://hooks.example.com/trigger/",
    ]) {
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 200 }));
      await sendWebhook(
        { url: blockedUrl, secret: null, bearerToken: "tok_abc" },
        payload,
        mockFetch,
        cfAccess,
      );
      const h = new Headers(mockFetch.mock.calls[0][1]?.headers);
      expect(h.has("CF-Access-Client-Id"), blockedUrl).toBe(false);
      expect(h.has("CF-Access-Client-Secret"), blockedUrl).toBe(false);
      expect(h.get("Authorization"), blockedUrl).toBe("Bearer tok_abc");
    }
  });
});

describe("extractWebhookCfAccess & allowlist parsing", () => {
  it("fails closed unless id, secret, and valid allowed hosts are all set", () => {
    expect(extractWebhookCfAccess(undefined)).toBeNull();
    expect(
      extractWebhookCfAccess({
        WEBHOOK_CF_ACCESS_CLIENT_ID: "id",
        WEBHOOK_CF_ACCESS_CLIENT_SECRET: "sec",
      }),
    ).toBeNull();
    expect(
      extractWebhookCfAccess({
        WEBHOOK_CF_ACCESS_CLIENT_ID: "id",
        WEBHOOK_CF_ACCESS_ALLOWED_HOSTS: "hooks.example.com",
      }),
    ).toBeNull();
    expect(
      extractWebhookCfAccess({
        WEBHOOK_CF_ACCESS_CLIENT_ID: "id",
        WEBHOOK_CF_ACCESS_CLIENT_SECRET: "sec",
        WEBHOOK_CF_ACCESS_ALLOWED_HOSTS: "*, *., *.com, https://bad/url",
      }),
    ).toBeNull();
    expect(
      extractWebhookCfAccess({
        WEBHOOK_CF_ACCESS_CLIENT_ID: "id\r\nX-Injected: 1",
        WEBHOOK_CF_ACCESS_CLIENT_SECRET: "sec",
        WEBHOOK_CF_ACCESS_ALLOWED_HOSTS: "hooks.example.com",
      }),
    ).toBeNull();
    expect(
      extractWebhookCfAccess({
        WEBHOOK_CF_ACCESS_CLIENT_ID: " cid ",
        WEBHOOK_CF_ACCESS_CLIENT_SECRET: " csec ",
        WEBHOOK_CF_ACCESS_ALLOWED_HOSTS:
          " Hooks.Example.COM. , *.trusted.example.com ",
      }),
    ).toEqual({
      clientId: "cid",
      clientSecret: "csec",
      allowedHosts: ["hooks.example.com", "*.trusted.example.com"],
    });
  });

  it("rejects overly broad wildcard patterns in parseWebhookCfAccessAllowedHosts", () => {
    expect(
      parseWebhookCfAccessAllowedHosts("*, *., *.com, valid.example.com"),
    ).toEqual(["valid.example.com"]);
    expect(
      isCfAccessHostAllowed("https://any.example.com", ["*", "*.com"]),
    ).toBe(false);
  });
});
