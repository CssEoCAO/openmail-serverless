import type { MiddlewareHandler } from "hono";
import { eq } from "drizzle-orm";
import { passkeys } from "../db/auth.schema";
import { isPasskeyRequired } from "../lib/is-dev";
import type { Variables } from "../variables";

/**
 * Refuses requests from session-cookie users who have not registered a passkey.
 *
 * The frontend already redirects unregistered users to /setup-passkey, but that
 * gate is bypassable (curl, devtools). This middleware is the server-side
 * counterpart so passkey registration is actually required to access data.
 *
 * API-key authenticated requests are allowed through: issuance of an API key
 * already requires a passkey when the policy is enabled (see api-keys-router).
 *
 * Local development and hosted deployments that set `REQUIRE_PASSKEY="false"`
 * skip the gate so email+password login works without registering a passkey.
 */
export const requirePasskey: MiddlewareHandler<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}> = async (c, next) => {
  if (!isPasskeyRequired(c.env)) return next();
  if (c.get("authMethod") === "apiKey") return next();

  const user = c.get("user");
  if (!user) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const db = c.get("db");
  const rows = await db
    .select({ id: passkeys.id })
    .from(passkeys)
    .where(eq(passkeys.userId, user.id))
    .limit(1);

  if (rows.length === 0) {
    return c.json(
      { error: "Passkey registration required", code: "PASSKEY_REQUIRED" },
      403,
    );
  }

  return next();
};
