import type { DrizzleD1Database } from "drizzle-orm/d1";
import { getWebhookConfig, type WebhookConfigInput } from "./webhook-config";
import { signWebhookBody } from "./webhook-signature";

const TIMEOUT_MS = 10_000;
const PREVIEW_LEN = 280;
const INVALID_HEADER_VALUE_RE = /[\s\x00-\x1f\x7f]/;
const VALID_HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface WebhookCfAccessConfig {
  clientId: string;
  clientSecret: string;
  allowedHosts: string[];
}

export interface WebhookCfAccessEnv {
  WEBHOOK_CF_ACCESS_CLIENT_ID?: string;
  WEBHOOK_CF_ACCESS_CLIENT_SECRET?: string;
  WEBHOOK_CF_ACCESS_ALLOWED_HOSTS?: string;
}

function isValidHostDomain(host: string): boolean {
  if (!host || host.length > 253) return false;
  const labels = host.split(".");
  return labels.every((label) => VALID_HOST_LABEL_RE.test(label));
}

function normalizeAllowedHostPattern(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed) return null;
  if (trimmed.startsWith("*.")) {
    const suffix = trimmed.slice(2);
    // Require at least two labels after "*." (e.g. "*.example.com", never "*.com").
    if (!suffix.includes(".") || !isValidHostDomain(suffix)) return null;
    return `*.${suffix}`;
  }
  if (!isValidHostDomain(trimmed)) return null;
  return trimmed;
}

/** Parse comma-separated host allowlist entries (`host.example.com` or `*.example.com`). */
export function parseWebhookCfAccessAllowedHosts(
  raw: string | undefined,
): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const normalized = normalizeAllowedHostPattern(part);
    if (normalized) seen.add(normalized);
  }
  return Array.from(seen);
}

/**
 * Extract optional Cloudflare Access service token config from Worker bindings.
 * Fail-closed: returns null unless client ID, client secret, and at least one
 * valid allowed host pattern are configured.
 */
export function extractWebhookCfAccess(
  env: WebhookCfAccessEnv | null | undefined,
): WebhookCfAccessConfig | null {
  if (!env) return null;
  const clientId = (env.WEBHOOK_CF_ACCESS_CLIENT_ID ?? "").trim();
  const clientSecret = (env.WEBHOOK_CF_ACCESS_CLIENT_SECRET ?? "").trim();
  if (
    !clientId ||
    !clientSecret ||
    INVALID_HEADER_VALUE_RE.test(clientId) ||
    INVALID_HEADER_VALUE_RE.test(clientSecret)
  ) {
    return null;
  }
  const allowedHosts = parseWebhookCfAccessAllowedHosts(
    env.WEBHOOK_CF_ACCESS_ALLOWED_HOSTS,
  );
  if (allowedHosts.length === 0) return null;
  return { clientId, clientSecret, allowedHosts };
}

/**
 * Check whether `targetUrl` is an HTTPS destination matching an explicit host
 * allowlist entry. Never sends Cloudflare Access credentials over plain HTTP or
 * to hosts outside the allowlist.
 */
export function isCfAccessHostAllowed(
  targetUrl: string,
  allowedHosts: readonly string[],
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.port !== "" && parsed.port !== "443") return false;
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) return false;

  for (const rawPattern of allowedHosts) {
    const pattern = normalizeAllowedHostPattern(rawPattern);
    if (!pattern) continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      if (
        hostname.endsWith(`.${suffix}`) &&
        hostname.length > suffix.length + 1
      ) {
        return true;
      }
    } else if (hostname === pattern) {
      return true;
    }
  }
  return false;
}

export interface WebhookAttachment {
  filename: string;
  contentType: string;
  size: number;
}

export interface WebhookPayload {
  event: "message.received";
  id: string;
  receivedAt: number;
  inbox: string;
  from: { address: string; name: string | null };
  subject: string;
  textPreview: string;
  conversationId: string;
  attachments: WebhookAttachment[];
  auth: { spf: string | null; dkim: string | null; dmarc: string | null };
  url: string;
}

/** Pure: assemble the webhook body from already-parsed email data. */
export function buildWebhookPayload(args: {
  emailId: string;
  receivedAt: number;
  inbox: string;
  fromAddress: string;
  fromName: string | null;
  subject: string | null;
  bodyText: string | null;
  conversationId: string;
  attachments: WebhookAttachment[];
  auth: { spf: string | null; dkim: string | null; dmarc: string | null };
  baseUrl: string;
}): WebhookPayload {
  return {
    event: "message.received",
    id: args.emailId,
    receivedAt: args.receivedAt,
    inbox: args.inbox,
    from: { address: args.fromAddress, name: args.fromName },
    subject: args.subject ?? "",
    textPreview: (args.bodyText ?? "").slice(0, PREVIEW_LEN),
    conversationId: args.conversationId,
    attachments: args.attachments,
    auth: args.auth,
    url: `${args.baseUrl.replace(/\/$/, "")}/m/${encodeURIComponent(args.emailId)}`,
  };
}

/**
 * Awaitable single POST. Never throws; returns a delivery result.
 * `fetchImpl` is injectable so tests don't have to mutate the global `fetch`
 * (which leaks across the parallel vitest-pool-workers isolates).
 */
export async function sendWebhook(
  config: WebhookConfigInput,
  payload: WebhookPayload,
  fetchImpl: typeof fetch = fetch,
  cfAccess?: WebhookCfAccessConfig | null,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "SaaSMail-Webhook/1",
    "X-SaaSMail-Event": payload.event,
  };
  if (config.secret) {
    headers["X-SaaSMail-Signature"] = await signWebhookBody(
      body,
      config.secret,
    );
  }
  if (config.bearerToken && !INVALID_HEADER_VALUE_RE.test(config.bearerToken)) {
    headers["Authorization"] = `Bearer ${config.bearerToken}`;
  }
  if (
    cfAccess &&
    cfAccess.clientId &&
    cfAccess.clientSecret &&
    !INVALID_HEADER_VALUE_RE.test(cfAccess.clientId) &&
    !INVALID_HEADER_VALUE_RE.test(cfAccess.clientSecret) &&
    isCfAccessHostAllowed(config.url, cfAccess.allowedHosts)
  ) {
    headers["CF-Access-Client-Id"] = cfAccess.clientId;
    headers["CF-Access-Client-Secret"] = cfAccess.clientSecret;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(config.url, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
      // A configured automation endpoint may legitimately be private HTTP,
      // but it must not silently redirect the signed body (and its signature)
      // to a different origin. `manual`, not `error`: the Workers runtime
      // rejects the "error" redirect mode with a TypeError on every call. A 3xx is
      // returned as-is and counts as a failed delivery (`res.ok` is false).
      redirect: "manual",
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Fire-and-forget delivery off the ingest path. No-op when unconfigured. */
export function deliverWebhook(
  db: DrizzleD1Database<any>,
  ctx: ExecutionContext,
  payload: WebhookPayload,
  cfAccess?: WebhookCfAccessConfig | null,
): void {
  ctx.waitUntil(
    (async () => {
      try {
        const config = await getWebhookConfig(db);
        if (!config) return;
        const result = await sendWebhook(config, payload, fetch, cfAccess);
        if (!result.ok) {
          console.warn(
            `Webhook delivery failed: ${result.status ?? result.error}`,
          );
        }
      } catch (err) {
        console.warn("Webhook delivery error:", err);
      }
    })(),
  );
}
