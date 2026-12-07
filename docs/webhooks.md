[saasmail](../README.md) › [Docs](README.md) › **Webhooks**

# Webhooks

POST to an external URL whenever a **new inbound message** is received — useful for help-desk automation (post to a team chat, trigger triage, draft a reply via n8n / Make / etc.).

- **Config:** Admins set a destination URL, optional signing secret, and optional Bearer token on the **API keys** page (`PUT /api/webhook`). Global, single best-effort attempt, **disabled by default** (no URL = nothing fires). Any HTTP(S) URL is accepted, including `http://` for local automation. `GET /api/webhook` only reports booleans (`hasSecret`, `hasBearerToken`) and never echoes credentials.
- **Event:** one `message.received` per received message (deduped by `Message-ID`; spam, `drop` and `auto_read` rules do not fire webhooks).
- **Security:**
  - When a signing `secret` is set, each request includes `X-SaaSMail-Signature: sha256=<hmac>`, an HMAC-SHA256 of the raw request body. Verify it before trusting the payload.
  - When a `bearerToken` is set, each request includes `Authorization: Bearer <token>`. Changing the webhook URL to a different origin (`scheme + host + port`) without supplying a new `bearerToken` automatically clears the stored token so it is never forwarded to another host or downgraded to plain HTTP; changing only the path or query on the same origin preserves it.
  - **Cloudflare Access destinations (optional):** to call a webhook behind Cloudflare Access, set the Worker secrets `WEBHOOK_CF_ACCESS_CLIENT_ID` and `WEBHOOK_CF_ACCESS_CLIENT_SECRET` plus the `WEBHOOK_CF_ACCESS_ALLOWED_HOSTS` var (comma-separated HTTPS hostnames or `*.example.com` wildcards). Fail-closed: `CF-Access-Client-Id` and `CF-Access-Client-Secret` are only attached to standard-port HTTPS (`443`) URLs whose host matches `WEBHOOK_CF_ACCESS_ALLOWED_HOSTS`, and redirects are never followed (`redirect: "manual"`). **Prefer exact hostnames** in `WEBHOOK_CF_ACCESS_ALLOWED_HOSTS` and avoid wildcards over public or shared multi-tenant suffixes (such as `*.workers.dev`, `*.pages.dev`, or `*.com.br`).
  - `POST /api/webhook/test` uses the same headers (signature, Bearer token, and allowed Cloudflare Access headers) to verify end-to-end delivery.

## Payload

```json
{
  "event": "message.received",
  "id": "abc123",
  "receivedAt": 1717459200,
  "inbox": "support@yourdomain.com",
  "from": { "address": "customer@example.com", "name": "Jane Customer" },
  "subject": "Help with my order",
  "textPreview": "Hi, I can't log in…",
  "conversationId": "…",
  "attachments": [
    { "filename": "screenshot.png", "contentType": "image/png", "size": 20481 }
  ],
  "auth": { "spf": "pass", "dkim": "pass", "dmarc": "pass" },
  "url": "https://mail.yourdomain.com/m/abc123"
}
```

## Verifying the signature

Node example:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(rawBody, header, secret) {
  const expected =
    "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(header ?? "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

---

**See also:** [Users and API keys](users-and-api-keys.md) · [Inboxes and timelines](inboxes.md) · [Per-inbox forwarding](inboxes.md#per-inbox-forwarding) if you want a copy of the mail itself rather than a callback
