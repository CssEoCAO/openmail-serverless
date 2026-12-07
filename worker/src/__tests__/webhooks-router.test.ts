import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, authFetch, cleanDb, createTestUser } from "./helpers";

beforeEach(async () => {
  await applyMigrations();
  await cleanDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("webhooks router", () => {
  it("GET returns empty config by default", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    const res = await authFetch("/api/webhook", { apiKey });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      url: "",
      hasSecret: false,
      hasBearerToken: false,
    });
  });

  it("PUT sets url+secret+bearerToken; GET reports flags without echoing credentials", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    const put = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://hook.d.com",
        secret: "shh",
        bearerToken: "tok_live_abc123",
      }),
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({
      url: "https://hook.d.com",
      hasSecret: true,
      hasBearerToken: true,
    });

    const get = await authFetch("/api/webhook", { apiKey });
    const body = (await get.json()) as Record<string, unknown>;
    expect(body).toEqual({
      url: "https://hook.d.com",
      hasSecret: true,
      hasBearerToken: true,
    });
    expect(JSON.stringify(body)).not.toContain("shh");
    expect(JSON.stringify(body)).not.toContain("tok_live_abc123");
  });

  it("PUT preserves bearerToken on same-origin updates, clears it on origin change, and allows explicit clearing", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://hook.d.com/v1",
        secret: "shh",
        bearerToken: "tok_123",
      }),
    });

    // Updating path/query on the SAME origin preserves both secret and bearerToken
    const sameOriginPut = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({ url: "https://hook.d.com/v2?env=prod" }),
    });
    expect(await sameOriginPut.json()).toEqual({
      url: "https://hook.d.com/v2?env=prod",
      hasSecret: true,
      hasBearerToken: true,
    });

    // Clear only bearerToken on same origin -> preserves secret
    const clearBearer = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://hook.d.com/v2?env=prod",
        bearerToken: null,
      }),
    });
    expect(await clearBearer.json()).toEqual({
      url: "https://hook.d.com/v2?env=prod",
      hasSecret: true,
      hasBearerToken: false,
    });

    // Re-set bearerToken and clear secret -> preserves bearerToken
    await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://hook.d.com/v2?env=prod",
        bearerToken: "tok_456",
      }),
    });
    const clearSecret = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://hook.d.com/v2?env=prod",
        secret: "",
      }),
    });
    expect(await clearSecret.json()).toEqual({
      url: "https://hook.d.com/v2?env=prod",
      hasSecret: false,
      hasBearerToken: true,
    });

    // Changing origin (host, port, or scheme downgrade to HTTP) without re-sending
    // bearerToken MUST clear it so the old token is never sent to the new destination.
    for (const newOriginUrl of [
      "https://other-host.d.com/hook",
      "https://other-host.d.com:8443/hook",
      "http://other-host.d.com/hook",
    ]) {
      await authFetch("/api/webhook", {
        apiKey,
        method: "PUT",
        body: JSON.stringify({
          url: "https://hook.d.com/v1",
          bearerToken: "tok_origin_bound",
        }),
      });
      const changedOrigin = await authFetch("/api/webhook", {
        apiKey,
        method: "PUT",
        body: JSON.stringify({ url: newOriginUrl }),
      });
      expect(await changedOrigin.json(), newOriginUrl).toEqual({
        url: newOriginUrl,
        hasSecret: false,
        hasBearerToken: false,
      });
    }

    // Explicitly supplying a new bearerToken when changing origin sets the new token
    const explicitNewOrigin = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://brand-new.d.com/hook",
        bearerToken: "tok_new_host",
      }),
    });
    expect(await explicitNewOrigin.json()).toEqual({
      url: "https://brand-new.d.com/hook",
      hasSecret: false,
      hasBearerToken: true,
    });
  });

  it("PUT with blank url disables the webhook and clears credentials", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://hook.d.com",
        secret: "shh",
        bearerToken: "tok_123",
      }),
    });
    const clear = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({ url: "" }),
    });
    expect(await clear.json()).toEqual({
      url: "",
      hasSecret: false,
      hasBearerToken: false,
    });
  });

  it("allows http:// urls (no scheme restriction)", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    const put = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({ url: "http://localhost:5678/webhook" }),
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({
      url: "http://localhost:5678/webhook",
      hasSecret: false,
      hasBearerToken: false,
    });
  });

  it("rejects malformed and non-HTTP webhook URLs", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    for (const url of ["not-a-url", "file:///etc/passwd"]) {
      const put = await authFetch("/api/webhook", {
        apiKey,
        method: "PUT",
        body: JSON.stringify({ url }),
      });
      expect(put.status).toBe(400);
    }
  });

  it("caps persisted URL, signing-secret, and bearerToken sizes and rejects whitespace in bearerToken", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    const tooLongUrl = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({ url: `https://example.com/${"x".repeat(2048)}` }),
    });
    const tooLongSecret = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://example.com/hook",
        secret: "x".repeat(1025),
      }),
    });
    const tooLongBearer = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://example.com/hook",
        bearerToken: "x".repeat(1025),
      }),
    });
    const whitespaceBearer = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://example.com/hook",
        bearerToken: "tok with space",
      }),
    });
    const crlfBearer = await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://example.com/hook",
        bearerToken: "tok\r\nX-Evil: 1",
      }),
    });

    expect(tooLongUrl.status).toBe(400);
    expect(tooLongSecret.status).toBe(400);
    expect(tooLongBearer.status).toBe(400);
    expect(whitespaceBearer.status).toBe(400);
    expect(crlfBearer.status).toBe(400);
  });

  it("POST /test returns 400 when unconfigured", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    const res = await authFetch("/api/webhook/test", {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(400);
  });

  it("POST /test attempts delivery to the configured URL and returns a result", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    // miniflare blocks outbound fetch in tests, so delivery fails fast — we're
    // verifying the endpoint wires config → sendWebhook → returns a result
    // (the delivery mechanics themselves are unit-tested in webhook-delivery).
    await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({ url: "http://127.0.0.1:1/webhook" }),
    });
    const res = await authFetch("/api/webhook/test", {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(typeof body.ok).toBe("boolean");
    expect(body.ok).toBe(false);
  });

  it("POST /test forwards Bearer and allowlisted CF-Access headers and accepts 202", async () => {
    const { apiKey } = await createTestUser({ role: "admin" });
    await authFetch("/api/webhook", {
      apiKey,
      method: "PUT",
      body: JSON.stringify({
        url: "https://hooks.example.com/trigger/",
        secret: "sig_sec",
        bearerToken: "tok_test_202",
      }),
    });

    const mutableEnv = env as unknown as Record<string, string | undefined>;
    const prevId = mutableEnv.WEBHOOK_CF_ACCESS_CLIENT_ID;
    const prevSecret = mutableEnv.WEBHOOK_CF_ACCESS_CLIENT_SECRET;
    const prevHosts = mutableEnv.WEBHOOK_CF_ACCESS_ALLOWED_HOSTS;
    mutableEnv.WEBHOOK_CF_ACCESS_CLIENT_ID = "cid-test.access";
    mutableEnv.WEBHOOK_CF_ACCESS_CLIENT_SECRET = "csec-test";
    mutableEnv.WEBHOOK_CF_ACCESS_ALLOWED_HOSTS = "hooks.example.com";

    try {
      const captured: Array<{ url: string; headers: Headers }> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        captured.push({
          url: String(input),
          headers: new Headers(init?.headers),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      });

      const res = await authFetch("/api/webhook/test", {
        apiKey,
        method: "POST",
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, status: 202 });
      expect(captured).toHaveLength(1);
      expect(captured[0].url).toBe("https://hooks.example.com/trigger/");
      expect(captured[0].headers.get("Authorization")).toBe(
        "Bearer tok_test_202",
      );
      expect(captured[0].headers.get("CF-Access-Client-Id")).toBe(
        "cid-test.access",
      );
      expect(captured[0].headers.get("CF-Access-Client-Secret")).toBe(
        "csec-test",
      );
      expect(captured[0].headers.get("X-SaaSMail-Signature")).toMatch(
        /^sha256=[0-9a-f]{64}$/,
      );

      // Switching URL to a host outside the allowlist without re-sending bearerToken
      // must NOT leak either CF-Access headers OR the previous Bearer token
      await authFetch("/api/webhook", {
        apiKey,
        method: "PUT",
        body: JSON.stringify({ url: "https://untrusted.example.net/hook" }),
      });
      const res2 = await authFetch("/api/webhook/test", {
        apiKey,
        method: "POST",
      });
      expect(res2.status).toBe(200);
      expect(captured).toHaveLength(2);
      expect(captured[1].headers.has("Authorization")).toBe(false);
      expect(captured[1].headers.has("CF-Access-Client-Id")).toBe(false);
      expect(captured[1].headers.has("CF-Access-Client-Secret")).toBe(false);
    } finally {
      mutableEnv.WEBHOOK_CF_ACCESS_CLIENT_ID = prevId;
      mutableEnv.WEBHOOK_CF_ACCESS_CLIENT_SECRET = prevSecret;
      mutableEnv.WEBHOOK_CF_ACCESS_ALLOWED_HOSTS = prevHosts;
    }
  });

  it("returns 403 for a non-admin caller", async () => {
    const { apiKey } = await createTestUser({
      id: "u-mem",
      role: "member",
      email: "member@example.com",
    });
    const res = await authFetch("/api/webhook", { apiKey });
    expect(res.status).toBe(403);
  });
});
