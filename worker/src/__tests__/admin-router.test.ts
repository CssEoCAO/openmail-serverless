import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import {
  applyMigrations,
  cleanDb,
  createTestUser,
  authFetch,
  getDb,
} from "./helpers";
import { users, passkeys } from "../db/auth.schema";
import { invitations } from "../db/invitations.schema";
import { appSettings } from "../db/app-settings.schema";
import { eq } from "drizzle-orm";

describe("admin router", () => {
  let apiKey: string;
  let userId: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
    ({ apiKey, userId } = await createTestUser({
      role: "admin",
    }));
  });

  describe("POST /api/admin/invites", () => {
    it("creates an invitation", async () => {
      const res = await authFetch("/api/admin/invites", {
        apiKey,
        method: "POST",
        body: JSON.stringify({ role: "member", expiresInDays: 7 }),
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.token).toBeDefined();
      expect(data.role).toBe("member");
    });

    it("creates invitation with email", async () => {
      const res = await authFetch("/api/admin/invites", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          role: "admin",
          email: "invited@example.com",
          expiresInDays: 3,
        }),
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.email).toBe("invited@example.com");
      expect(typeof data.expiresAt).toBe("number");
    });

    it("creates a non-expiring invitation when expiresInDays is null", async () => {
      const res = await authFetch("/api/admin/invites", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          role: "member",
          email: "permanent-invite@example.com",
          expiresInDays: null,
        }),
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.token).toBeDefined();
      expect(data.role).toBe("member");
      expect(data.email).toBe("permanent-invite@example.com");
      expect(data.expiresAt).toBeNull();

      const listRes = await authFetch("/api/admin/invites", { apiKey });
      expect(listRes.status).toBe(200);
      const listed = await listRes.json();
      const found = listed.find((i: { id: string }) => i.id === data.id);
      expect(found).toBeDefined();
      expect(found.expiresAt).toBeNull();
    });

    it("rejects out-of-range expiresInDays", async () => {
      const res = await authFetch("/api/admin/invites", {
        apiKey,
        method: "POST",
        body: JSON.stringify({ role: "member", expiresInDays: 0 }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe("POST /api/admin/users", () => {
    it("creates a user directly without an invitation", async () => {
      const res = await authFetch("/api/admin/users", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          name: "Direct Member",
          email: "direct@example.com",
          password: "securepassword123",
          role: "member",
        }),
      });
      expect(res.status).toBe(201);
      const created = await res.json();
      expect(created.id).toBeDefined();
      expect(created.name).toBe("Direct Member");
      expect(created.email).toBe("direct@example.com");
      expect(created.role).toBe("member");
      expect(created.hasPasskey).toBe(false);
      expect(typeof created.createdAt).toBe("number");

      const listRes = await authFetch("/api/admin/users", { apiKey });
      const listed = await listRes.json();
      expect(
        listed.some((u: { email: string }) => u.email === "direct@example.com"),
      ).toBe(true);
    });

    it("allows signing in with the created user credentials", async () => {
      const res = await authFetch("/api/admin/users", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          name: "Login Test",
          email: "login-direct@example.com",
          password: "securepassword123",
          role: "admin",
        }),
      });
      expect(res.status).toBe(201);

      const signInRes = await authFetch("/api/auth/sign-in/email", {
        method: "POST",
        body: JSON.stringify({
          email: "login-direct@example.com",
          password: "securepassword123",
        }),
      });
      expect(signInRes.status).toBe(200);
      const session = await signInRes.json();
      expect(session.user?.email).toBe("login-direct@example.com");
    });

    it("rejects duplicate email", async () => {
      const first = await authFetch("/api/admin/users", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          name: "First",
          email: "dup@example.com",
          password: "securepassword123",
          role: "member",
        }),
      });
      expect(first.status).toBe(201);

      const second = await authFetch("/api/admin/users", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          name: "Second",
          email: "dup@example.com",
          password: "securepassword123",
          role: "member",
        }),
      });
      expect(second.status).toBe(400);
      const body = await second.json();
      expect(body.error).toMatch(/already exist/i);
    });

    it("rejects short password or blank name", async () => {
      const shortPw = await authFetch("/api/admin/users", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          name: "Short Pw",
          email: "short@example.com",
          password: "123",
          role: "member",
        }),
      });
      expect(shortPw.status).toBe(400);

      const blankName = await authFetch("/api/admin/users", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          name: "   ",
          email: "blank@example.com",
          password: "securepassword123",
          role: "member",
        }),
      });
      expect(blankName.status).toBe(400);
    });

    it("rejects non-admin users", async () => {
      await cleanDb();
      const { apiKey: memberApiKey } = await createTestUser({ role: "member" });

      const res = await authFetch("/api/admin/users", {
        apiKey: memberApiKey,
        method: "POST",
        body: JSON.stringify({
          name: "Unauthorized",
          email: "unauth@example.com",
          password: "securepassword123",
          role: "member",
        }),
      });
      expect(res.status).toBe(403);
    });
  });

  describe("GET /api/admin/invites", () => {
    it("lists all invitations", async () => {
      // Create an invite first
      await authFetch("/api/admin/invites", {
        apiKey,
        method: "POST",
        body: JSON.stringify({ role: "member", expiresInDays: 7 }),
      });

      const res = await authFetch("/api/admin/invites", { apiKey });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("GET /api/admin/users", () => {
    it("lists users with passkey status", async () => {
      const res = await authFetch("/api/admin/users", { apiKey });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).toHaveLength(1);
      expect(data[0].hasPasskey).toBe(false);
    });

    it("shows hasPasskey=true when passkey exists", async () => {
      const db = getDb();
      await db.insert(passkeys).values({
        id: "pk-1",
        publicKey: "test-key",
        userId,
        credentialID: "cred-1",
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
      });

      const res = await authFetch("/api/admin/users", { apiKey });
      const data = await res.json();
      expect(data[0].hasPasskey).toBe(true);
    });
  });

  describe("PATCH /api/admin/users/:id/role", () => {
    it("updates user role", async () => {
      const db = getDb();
      const now = Date.now();
      await db.insert(users).values({
        id: "user-2",
        name: "Other User",
        email: "other@example.com",
        emailVerified: false,
        createdAt: new Date(now),
        updatedAt: new Date(now),
        role: "member",
      });

      const res = await authFetch("/api/admin/users/user-2/role", {
        apiKey,
        method: "PATCH",
        body: JSON.stringify({ role: "admin" }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
    });

    it("cannot change own role", async () => {
      const res = await authFetch(`/api/admin/users/${userId}/role`, {
        apiKey,
        method: "PATCH",
        body: JSON.stringify({ role: "member" }),
      });
      expect(res.status).toBe(400);
    });

    it("returns 404 for nonexistent user", async () => {
      const res = await authFetch("/api/admin/users/nonexistent/role", {
        apiKey,
        method: "PATCH",
        body: JSON.stringify({ role: "admin" }),
      });
      expect(res.status).toBe(404);
    });
  });

  describe("DELETE /api/admin/users/:id", () => {
    it("deletes a user", async () => {
      const db = getDb();
      const now = Date.now();
      await db.insert(users).values({
        id: "user-2",
        name: "Other User",
        email: "other@example.com",
        emailVerified: false,
        createdAt: new Date(now),
        updatedAt: new Date(now),
        role: "member",
      });

      const res = await authFetch("/api/admin/users/user-2", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(200);
    });

    it("cannot delete self", async () => {
      const res = await authFetch(`/api/admin/users/${userId}`, {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(400);
    });

    it("returns 404 for nonexistent user", async () => {
      const res = await authFetch("/api/admin/users/nonexistent", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(404);
    });
  });

  describe("DELETE /api/admin/invites/:id", () => {
    it("revokes a pending invite", async () => {
      const db = getDb();
      const now = new Date();
      await db.insert(invitations).values({
        id: "invite-1",
        token: crypto.randomUUID(),
        role: "member",
        email: null,
        expiresAt: new Date(now.getTime() + 86400000),
        usedBy: null,
        usedAt: null,
        createdBy: userId,
        createdAt: now,
      });

      const res = await authFetch("/api/admin/invites/invite-1", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);

      const remaining = await db
        .select()
        .from(invitations)
        .where(eq(invitations.id, "invite-1"))
        .get();
      expect(remaining).toBeUndefined();
    });

    it("does not erase an accepted or in-progress invite claim", async () => {
      const db = getDb();
      const now = new Date();
      const now2 = Date.now();
      await db.insert(users).values({
        id: "user-2",
        name: "Accepted User",
        email: "accepted@example.com",
        emailVerified: false,
        createdAt: new Date(now2),
        updatedAt: new Date(now2),
        role: "member",
      });
      await db.insert(invitations).values({
        id: "invite-2",
        token: crypto.randomUUID(),
        role: "member",
        email: "accepted@example.com",
        expiresAt: new Date(now.getTime() + 86400000),
        usedBy: "user-2",
        usedAt: now,
        createdBy: userId,
        createdAt: now,
      });

      const res = await authFetch("/api/admin/invites/invite-2", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(409);
      const data = await res.json();
      expect(data.error).toContain("already in progress");
      expect(
        await db
          .select()
          .from(invitations)
          .where(eq(invitations.id, "invite-2"))
          .get(),
      ).toBeDefined();
    });

    it("returns 404 for nonexistent invite id", async () => {
      const res = await authFetch("/api/admin/invites/nonexistent", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(404);
    });

    it("rejects non-admin for revoke endpoint", async () => {
      await cleanDb();
      const { apiKey: memberApiKey } = await createTestUser({ role: "member" });

      const res = await authFetch("/api/admin/invites/any-id", {
        apiKey: memberApiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(403);
    });
  });

  describe("admin guard", () => {
    it("rejects non-admin users", async () => {
      await cleanDb();
      const { apiKey: memberApiKey } = await createTestUser({
        role: "member",
      });

      const res = await authFetch("/api/admin/users", {
        apiKey: memberApiKey,
      });
      expect(res.status).toBe(403);
    });
  });

  describe("PATCH /api/admin/settings", () => {
    it("updates the brand name and persists it", async () => {
      const res = await authFetch("/api/admin/settings", {
        apiKey,
        method: "PATCH",
        body: JSON.stringify({ brandName: "  Acme Mail  " }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      // Whitespace is trimmed before storing.
      expect(data.brandName).toBe("Acme Mail");

      const db = getDb();
      const row = await db
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, "brand_name"))
        .get();
      expect(row?.value).toBe("Acme Mail");
      expect(row?.updatedBy).toBe(userId);
    });

    it("resets the brand name when null is sent", async () => {
      // Seed an existing custom value first.
      await authFetch("/api/admin/settings", {
        apiKey,
        method: "PATCH",
        body: JSON.stringify({ brandName: "Acme Mail" }),
      });

      const res = await authFetch("/api/admin/settings", {
        apiKey,
        method: "PATCH",
        body: JSON.stringify({ brandName: null }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.brandName).toBe("OpenMail Serverless");
    });

    it("rejects brand names that are too long", async () => {
      const res = await authFetch("/api/admin/settings", {
        apiKey,
        method: "PATCH",
        body: JSON.stringify({ brandName: "x".repeat(41) }),
      });
      expect(res.status).toBe(400);
    });

    it("rejects empty / whitespace-only brand names", async () => {
      const res = await authFetch("/api/admin/settings", {
        apiKey,
        method: "PATCH",
        body: JSON.stringify({ brandName: "   " }),
      });
      expect(res.status).toBe(400);
    });

    it("rejects non-admin users", async () => {
      await cleanDb();
      const { apiKey: memberApiKey } = await createTestUser({
        role: "member",
      });

      const res = await authFetch("/api/admin/settings", {
        apiKey: memberApiKey,
        method: "PATCH",
        body: JSON.stringify({ brandName: "Acme Mail" }),
      });
      expect(res.status).toBe(403);
    });
  });
});
