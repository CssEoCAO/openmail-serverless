import { and, eq, or } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { schema } from "../db/schema";
import { inboxRules, type InboxRule } from "../db/inbox-rules.schema";

export type Database = DrizzleD1Database<typeof schema>;

export type InboxRuleMatchType = "exact" | "prefix";
export type InboxRuleAction = "drop" | "auto_read";

/** Hard ceiling so rule lookup stays bounded in a single small D1 read. */
export const MAX_INBOX_RULES = 200;

const EXACT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Reject whitespace and ASCII control chars (CR/LF/NUL/etc.) in prefixes.
const INVALID_PREFIX_CHAR_RE = /[\s\u0000-\u001f\u007f]/;

/**
 * Normalize and validate an inbox rule pattern for its match type.
 * Returns `{ ok: true, pattern }` or `{ ok: false, error }`.
 */
export function validateInboxRulePattern(
  matchType: InboxRuleMatchType,
  rawPattern: string,
): { ok: true; pattern: string } | { ok: false; error: string } {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) {
    return { ok: false, error: "Pattern is required." };
  }
  if (pattern.length > 254) {
    return { ok: false, error: "Pattern must be at most 254 characters." };
  }

  if (matchType === "exact") {
    const at = pattern.indexOf("@");
    const domain = at >= 0 ? pattern.slice(at + 1) : "";
    if (
      INVALID_PREFIX_CHAR_RE.test(pattern) ||
      !EXACT_EMAIL_RE.test(pattern) ||
      domain.startsWith(".") ||
      domain.endsWith(".") ||
      domain.includes("..")
    ) {
      return {
        ok: false,
        error: "Enter a valid recipient email address for an exact rule.",
      };
    }
    return { ok: true, pattern };
  }

  // matchType === "prefix"
  if (pattern.length < 2) {
    return {
      ok: false,
      error: "Prefix must be at least 2 characters long.",
    };
  }
  if (INVALID_PREFIX_CHAR_RE.test(pattern)) {
    return {
      ok: false,
      error: "Prefix cannot contain spaces or control characters.",
    };
  }
  if (pattern.startsWith("@")) {
    return {
      ok: false,
      error:
        "Prefix cannot start with @. Match the start of the address, e.g. test- or noreply@.",
    };
  }
  const atCount = (pattern.match(/@/g) ?? []).length;
  if (atCount > 1) {
    return {
      ok: false,
      error: "Prefix can contain at most one @.",
    };
  }
  return { ok: true, pattern };
}

/**
 * Pick the highest-precedence matching rule for a recipient address:
 * 1. Exact match always beats prefix match.
 * 2. Among matching prefix rules, the longest (most specific) prefix wins.
 * 3. Deterministic tie-breaker: `drop` beats `auto_read`.
 */
export function resolveMatchingRule<
  T extends Pick<InboxRule, "pattern" | "matchType" | "action">,
>(recipient: string, rules: readonly T[]): T | null {
  const addr = recipient.trim().toLowerCase();
  if (!addr) return null;

  let bestExact: T | null = null;
  let bestPrefix: T | null = null;
  let bestPrefixLen = -1;

  for (const rule of rules) {
    const pattern = rule.pattern.trim().toLowerCase();
    if (!pattern) continue;

    if (rule.matchType === "exact") {
      if (addr === pattern) {
        if (
          !bestExact ||
          (bestExact.action !== "drop" && rule.action === "drop")
        ) {
          bestExact = rule;
        }
      }
    } else if (rule.matchType === "prefix") {
      if (addr.startsWith(pattern)) {
        if (
          !bestPrefix ||
          pattern.length > bestPrefixLen ||
          (pattern.length === bestPrefixLen &&
            bestPrefix.action !== "drop" &&
            rule.action === "drop")
        ) {
          bestPrefix = rule;
          bestPrefixLen = pattern.length;
        }
      }
    }
  }

  return bestExact ?? bestPrefix;
}

/**
 * Look up the active inbound rule for a recipient address in a single bounded
 * D1 query backed by the `(match_type, pattern)` unique index.
 */
export async function matchInboxRule(
  db: Database,
  recipient: string,
): Promise<InboxRule | null> {
  const addr = recipient.trim().toLowerCase();
  if (!addr) return null;

  const candidates = await db
    .select()
    .from(inboxRules)
    .where(
      or(
        and(eq(inboxRules.matchType, "exact"), eq(inboxRules.pattern, addr)),
        eq(inboxRules.matchType, "prefix"),
      ),
    )
    .limit(MAX_INBOX_RULES);

  return resolveMatchingRule(addr, candidates);
}
