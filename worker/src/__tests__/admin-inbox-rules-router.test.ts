import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { applyMigrations, authFetch, cleanDb, createTestUser } from "./helpers";

describe("admin inbox rules router", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
  });

  it("rejects unauthenticated callers with 401 and non-admin members with 403", async () => {
    const unauth = await authFetch("/api/admin/inbox-rules");
    expect(unauth.status).toBe(401);

    const { apiKey: memberKey } = await createTestUser({
      id: "u-member",
      role: "member",
      email: "member@example.com",
    });

    expect(
      (await authFetch("/api/admin/inbox-rules", { apiKey: memberKey })).status,
    ).toBe(403);
    expect(
      (
        await authFetch("/api/admin/inbox-rules", {
          apiKey: memberKey,
          method: "POST",
          body: JSON.stringify({
            pattern: "test-",
            matchType: "prefix",
            action: "drop",
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await authFetch("/api/admin/inbox-rules/rule-1", {
          apiKey: memberKey,
          method: "PATCH",
          body: JSON.stringify({ action: "auto_read" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await authFetch("/api/admin/inbox-rules/rule-1", {
          apiKey: memberKey,
          method: "DELETE",
        })
      ).status,
    ).toBe(403);
  });

  it("supports full CRUD with normalization, validation, duplicate 409 and 404", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });

    // Empty initially
    const list0 = await authFetch("/api/admin/inbox-rules", { apiKey });
    expect(list0.status).toBe(200);
    expect(await list0.json()).toEqual([]);

    // Create prefix rule (normalizes uppercase + trims note)
    const createPrefix = await authFetch("/api/admin/inbox-rules", {
      apiKey,
      method: "POST",
      body: JSON.stringify({
        pattern: "  TEST- ",
        matchType: "prefix",
        action: "drop",
        note: "  Test mailboxes  ",
      }),
    });
    expect(createPrefix.status).toBe(201);
    const prefixRule = (await createPrefix.json()) as {
      id: string;
      pattern: string;
      matchType: string;
      action: string;
      note: string | null;
      createdAt: number;
      updatedAt: number;
    };
    expect(prefixRule).toMatchObject({
      pattern: "test-",
      matchType: "prefix",
      action: "drop",
      note: "Test mailboxes",
    });

    // Create exact rule
    const createExact = await authFetch("/api/admin/inbox-rules", {
      apiKey,
      method: "POST",
      body: JSON.stringify({
        pattern: "Invoices@Sub.Example.COM",
        matchType: "exact",
        action: "auto_read",
      }),
    });
    expect(createExact.status).toBe(201);
    const exactRule = (await createExact.json()) as {
      id: string;
      pattern: string;
      matchType: string;
      action: string;
      note: string | null;
    };
    expect(exactRule).toMatchObject({
      pattern: "invoices@sub.example.com",
      matchType: "exact",
      action: "auto_read",
      note: null,
    });

    // Duplicate (matchType, pattern) -> 409
    const dup = await authFetch("/api/admin/inbox-rules", {
      apiKey,
      method: "POST",
      body: JSON.stringify({
        pattern: "test-",
        matchType: "prefix",
        action: "auto_read",
      }),
    });
    expect(dup.status).toBe(409);

    // Invalid exact email -> 400
    const badExact = await authFetch("/api/admin/inbox-rules", {
      apiKey,
      method: "POST",
      body: JSON.stringify({
        pattern: "not-an-email",
        matchType: "exact",
        action: "auto_read",
      }),
    });
    expect(badExact.status).toBe(400);

    // Invalid short prefix -> 400
    const badPrefix = await authFetch("/api/admin/inbox-rules", {
      apiKey,
      method: "POST",
      body: JSON.stringify({
        pattern: "x",
        matchType: "prefix",
        action: "drop",
      }),
    });
    expect(badPrefix.status).toBe(400);

    // Invalid @-leading prefix -> 400
    const atPrefix = await authFetch("/api/admin/inbox-rules", {
      apiKey,
      method: "POST",
      body: JSON.stringify({
        pattern: "@example.com",
        matchType: "prefix",
        action: "drop",
      }),
    });
    expect(atPrefix.status).toBe(400);

    // List returns both rules
    const list1 = await authFetch("/api/admin/inbox-rules", { apiKey });
    expect(list1.status).toBe(200);
    const listed = (await list1.json()) as Array<{ id: string }>;
    expect(listed.map((r) => r.id).sort()).toEqual(
      [prefixRule.id, exactRule.id].sort(),
    );

    // PATCH action and note
    const patchRes = await authFetch(
      `/api/admin/inbox-rules/${prefixRule.id}`,
      {
        apiKey,
        method: "PATCH",
        body: JSON.stringify({ action: "auto_read", note: null }),
      },
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      id: string;
      action: string;
      note: string | null;
    };
    expect(patched).toMatchObject({
      id: prefixRule.id,
      action: "auto_read",
      note: null,
    });

    // PATCH empty body -> 400
    const emptyPatch = await authFetch(
      `/api/admin/inbox-rules/${prefixRule.id}`,
      {
        apiKey,
        method: "PATCH",
        body: JSON.stringify({}),
      },
    );
    expect(emptyPatch.status).toBe(400);

    // PATCH nonexistent -> 404
    const missingPatch = await authFetch("/api/admin/inbox-rules/missing-id", {
      apiKey,
      method: "PATCH",
      body: JSON.stringify({ action: "drop" }),
    });
    expect(missingPatch.status).toBe(404);

    // DELETE rule
    const delRes = await authFetch(`/api/admin/inbox-rules/${exactRule.id}`, {
      apiKey,
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true });

    // DELETE again -> 404
    const delAgain = await authFetch(`/api/admin/inbox-rules/${exactRule.id}`, {
      apiKey,
      method: "DELETE",
    });
    expect(delAgain.status).toBe(404);
  });

  it("publishes /api/admin/inbox-rules in OpenAPI /doc", async () => {
    const res = await exports.default.fetch("http://localhost/doc");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    expect(doc.paths["/api/admin/inbox-rules"]?.get).toBeDefined();
    expect(doc.paths["/api/admin/inbox-rules"]?.post).toBeDefined();
    expect(doc.paths["/api/admin/inbox-rules/{id}"]?.patch).toBeDefined();
    expect(doc.paths["/api/admin/inbox-rules/{id}"]?.delete).toBeDefined();
  });
});
