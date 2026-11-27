import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import {
  applyMigrations,
  cleanDb,
  createTestUser,
  authFetch,
  getDb,
} from "./helpers";
import { env } from "cloudflare:workers";
import { invitations } from "../db/invitations.schema";

describe("invites router", () => {
  let apiKey: string;
  let userId: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
    ({ apiKey, userId } = await createTestUser({ role: "admin" }));
  });

  async function createInvite(
    opts: { email?: string; expired?: boolean; noExpiry?: boolean } = {},
  ) {
    const db = getDb();
    const now = new Date();
    const expiresAt = opts.noExpiry
      ? null
      : opts.expired
        ? new Date(now.getTime() - 86400000) // expired
        : new Date(now.getTime() + 86400000 * 7); // 7 days

    const invite = {
      id: crypto.randomUUID(),
      token: crypto.randomUUID(),
      role: "member",
      email: opts.email ?? null,
      expiresAt,
      usedBy: null,
      usedAt: null,
      createdBy: userId,
      createdAt: now,
    };
    await db.insert(invitations).values(invite);
    return invite;
  }

  describe("GET /api/invites/:token", () => {
    it("returns valid=true for valid invitation", async () => {
      const invite = await createInvite();
      const res = await authFetch(`/api/invites/${invite.token}`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.valid).toBe(true);
      expect(data.role).toBe("member");
    });

    it("returns valid=true for non-expiring invitation", async () => {
      const invite = await createInvite({ noExpiry: true });
      const res = await authFetch(`/api/invites/${invite.token}`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.valid).toBe(true);
      expect(data.role).toBe("member");
    });

    it("returns valid=false for nonexistent token", async () => {
      const res = await authFetch("/api/invites/nonexistent");
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.valid).toBe(false);
    });

    it("returns valid=false for expired token", async () => {
      const invite = await createInvite({ expired: true });
      const res = await authFetch(`/api/invites/${invite.token}`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.valid).toBe(false);
    });

    it("returns valid=false for used token", async () => {
      const db = getDb();
      const invite = await createInvite();
      // Mark as used
      await db
        .update(invitations)
        .set({
          usedBy: userId,
          usedAt: new Date(),
        })
        .where(
          (await import("drizzle-orm")).eq(invitations.token, invite.token),
        );

      const res = await authFetch(`/api/invites/${invite.token}`);
      const data = await res.json();
      expect(data.valid).toBe(false);
    });
  });

  describe("POST /api/invites/accept", () => {
    it("creates a user from valid invitation", async () => {
      const invite = await createInvite();
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "New User",
          email: "newuser@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.userId).toBeDefined();
    });

    it("rejects invalid token", async () => {
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: "invalid-token",
          name: "User",
          email: "user@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(400);
    });

    it("rejects expired invitation", async () => {
      const invite = await createInvite({ expired: true });
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "User",
          email: "user@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(400);
    });

    it("rejects email mismatch when invite has email", async () => {
      const invite = await createInvite({ email: "specific@example.com" });
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "User",
          email: "different@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(400);
    });

    it("tells an unauthenticated visitor nothing about an internal failure", async () => {
      // This route is public. Dropping a table better-auth writes to makes
      // account creation throw a raw D1 error instead of its own APIError —
      // and a D1 error's message names the statement it was running, on a
      // path whose bound parameters are the credentials being registered.
      const invite = await createInvite();
      await env.DB.prepare("DROP TABLE accounts").run();
      try {
        const res = await authFetch("/api/invites/accept", {
          method: "POST",
          body: JSON.stringify({
            token: invite.token,
            name: "User",
            email: "leaky@example.com",
            password: "securepassword123",
          }),
        });

        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).not.toMatch(/no such table/i);
        expect(body.error).not.toMatch(/accounts/i);
        expect(body.error).not.toMatch(/insert|select|sql|d1_error/i);
        // Still says what happened, in the visitor's terms.
        expect(body.error).toMatch(/try again/i);
      } finally {
        await applyMigrations();
      }
    });

    it("forwards better-auth's own message for an address already registered", async () => {
      // The other half of the rule: the text written for the person filling
      // the form must survive, or every failure becomes "try again".
      const invite = await createInvite();
      await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "First",
          email: "taken@example.com",
          password: "securepassword123",
        }),
      });

      const second = await createInvite();
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: second.token,
          name: "Second",
          email: "taken@example.com",
          password: "securepassword123",
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/already exist/i);
      expect(body.error).not.toMatch(/try again/i);

      // The rejected attempt must not burn the invitation.
      const stillValid = await authFetch(`/api/invites/${second.token}`);
      expect((await stillValid.json()).valid).toBe(true);
    });

    it("does not burn a non-expiring invite when an existing email is submitted", async () => {
      await createTestUser({
        id: "existing-member-1",
        email: "existing-member@example.com",
      });
      const invite = await createInvite({ noExpiry: true });

      const dupRes = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "Duplicate",
          email: "Existing-Member@Example.com",
          password: "securepassword123",
        }),
      });
      expect(dupRes.status).toBe(400);
      const dupBody = (await dupRes.json()) as { error: string };
      expect(dupBody.error).toMatch(/already exist/i);

      // Token must still be valid and unclaimed in the database.
      const check = await authFetch(`/api/invites/${invite.token}`);
      expect((await check.json()).valid).toBe(true);

      const db = getDb();
      const { eq } = await import("drizzle-orm");
      const row = await db
        .select()
        .from(invitations)
        .where(eq(invitations.token, invite.token))
        .get();
      expect(row?.usedAt).toBeNull();
      expect(row?.usedBy).toBeNull();

      // The same invite can still be accepted with a fresh email.
      const okRes = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "Fresh Member",
          email: "fresh-after-dup@example.com",
          password: "securepassword123",
        }),
      });
      expect(okRes.status).toBe(200);
    });

    it("accepts when email matches invite email", async () => {
      const invite = await createInvite({ email: "specific@example.com" });
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "User",
          email: "specific@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(200);
    });

    it("matches an invitation email case-insensitively", async () => {
      const invite = await createInvite({ email: "Specific@Example.com" });
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "User",
          email: "specific@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(200);
    });

    it("allows only one concurrent acceptance of the same token", async () => {
      const invite = await createInvite();
      const accept = (email: string) =>
        authFetch("/api/invites/accept", {
          method: "POST",
          body: JSON.stringify({
            token: invite.token,
            name: "Concurrent User",
            email,
            password: "securepassword123",
          }),
        });

      const responses = await Promise.all([
        accept("first@example.com"),
        accept("second@example.com"),
      ]);
      expect(responses.map((res) => res.status).sort()).toEqual([200, 400]);
    });

    it("creates a user from a non-expiring invitation and marks it used", async () => {
      const invite = await createInvite({ noExpiry: true });
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "Permanent Invite User",
          email: "permanent@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.userId).toBeDefined();

      // Still one-time use: second validation/acceptance is rejected.
      const check = await authFetch(`/api/invites/${invite.token}`);
      expect((await check.json()).valid).toBe(false);

      const second = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "Second User",
          email: "second-perm@example.com",
          password: "securepassword123",
        }),
      });
      expect(second.status).toBe(400);
    });

    it("allows only one concurrent acceptance of a non-expiring token", async () => {
      const invite = await createInvite({ noExpiry: true });
      const accept = (email: string) =>
        authFetch("/api/invites/accept", {
          method: "POST",
          body: JSON.stringify({
            token: invite.token,
            name: "Concurrent User",
            email,
            password: "securepassword123",
          }),
        });

      const responses = await Promise.all([
        accept("perm-first@example.com"),
        accept("perm-second@example.com"),
      ]);
      expect(responses.map((res) => res.status).sort()).toEqual([200, 400]);
    });

    it("does not reopen an old in-progress claim", async () => {
      const db = getDb();
      const invite = await createInvite();
      await db
        .update(invitations)
        .set({ usedAt: new Date(Date.now() - 24 * 60 * 60 * 1000) })
        .where(
          (await import("drizzle-orm")).eq(invitations.token, invite.token),
        );

      const status = await authFetch(`/api/invites/${invite.token}`);
      expect((await status.json()).valid).toBe(false);

      const accepted = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "Late User",
          email: "late@example.com",
          password: "securepassword123",
        }),
      });
      expect(accepted.status).toBe(400);
    });
  });
});
