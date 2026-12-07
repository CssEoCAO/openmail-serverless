import { eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { appSettings } from "../db/app-settings.schema";

const WEBHOOK_KEY = "webhook";
const INVALID_HEADER_TOKEN_RE = /[\s\x00-\x1f\x7f]/;

export interface WebhookConfig {
  url: string;
  secret: string | null;
  bearerToken: string | null;
}

export interface WebhookConfigInput {
  url: string;
  secret: string | null;
  bearerToken?: string | null;
}

/** Read the single global webhook config. null = unconfigured/disabled/malformed. */
export async function getWebhookConfig(
  db: DrizzleD1Database<any>,
): Promise<WebhookConfig | null> {
  const rows = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.key, WEBHOOK_KEY))
    .limit(1);
  const raw = rows[0]?.value;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      url?: unknown;
      secret?: unknown;
      bearerToken?: unknown;
    };
    const url = typeof parsed.url === "string" ? parsed.url.trim() : "";
    if (!url) return null;
    const secret =
      typeof parsed.secret === "string" && parsed.secret.length > 0
        ? parsed.secret
        : null;
    const bearerToken =
      typeof parsed.bearerToken === "string" &&
      parsed.bearerToken.length > 0 &&
      !INVALID_HEADER_TOKEN_RE.test(parsed.bearerToken)
        ? parsed.bearerToken
        : null;
    return { url, secret, bearerToken };
  } catch {
    return null;
  }
}

/** Write the global webhook config. Pass null (or a blank url) to clear/disable. */
export async function setWebhookConfig(
  db: DrizzleD1Database<any>,
  cfg: WebhookConfigInput | null,
  updatedBy: string | null,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const url = cfg?.url.trim() ?? "";
  const bearerToken =
    cfg?.bearerToken &&
    cfg.bearerToken.length > 0 &&
    !INVALID_HEADER_TOKEN_RE.test(cfg.bearerToken)
      ? cfg.bearerToken
      : null;
  const value = url
    ? JSON.stringify({
        url,
        secret: cfg?.secret && cfg.secret.length > 0 ? cfg.secret : null,
        bearerToken,
      })
    : null;
  await db
    .insert(appSettings)
    .values({ key: WEBHOOK_KEY, value, updatedAt: now, updatedBy })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value, updatedAt: now, updatedBy },
    });
}
