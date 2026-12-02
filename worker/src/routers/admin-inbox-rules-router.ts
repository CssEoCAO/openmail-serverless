import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { and, asc, desc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { inboxRules, type InboxRule } from "../db/inbox-rules.schema";
import { json200Response, json201Response } from "../lib/helpers";
import { MAX_INBOX_RULES, validateInboxRulePattern } from "../lib/inbox-rules";
import type { Variables } from "../variables";

export const adminInboxRulesRouter = new OpenAPIHono<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>();

const MatchTypeSchema = z.enum(["exact", "prefix"]);
const ActionSchema = z.enum(["drop", "auto_read"]);

const InboxRuleSchema = z.object({
  id: z.string(),
  pattern: z.string(),
  matchType: MatchTypeSchema,
  action: ActionSchema,
  note: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const CreateInboxRuleSchema = z.object({
  pattern: z.string().trim().min(1).max(254),
  matchType: MatchTypeSchema,
  action: ActionSchema,
  note: z.string().trim().max(500).nullable().optional(),
});

const PatchInboxRuleSchema = z
  .object({
    action: ActionSchema.optional(),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .refine(
    (b) => b.action !== undefined || b.note !== undefined,
    "must update at least one field",
  );

const DeleteResponseSchema = z.object({ deleted: z.literal(true) });
const ErrorSchema = z.object({ error: z.string() });

function toDTO(r: InboxRule) {
  return {
    id: r.id,
    pattern: r.pattern,
    matchType: r.matchType,
    action: r.action,
    note: r.note,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

// --- GET /api/admin/inbox-rules ---
const listRulesRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Admin Inboxes"],
  description: "List inbound recipient rules (drop / auto_read), newest first.",
  responses: {
    ...json200Response(z.array(InboxRuleSchema), "List of inbound rules"),
  },
});

adminInboxRulesRouter.openapi(listRulesRoute, async (c) => {
  const db = c.get("db");
  const rows = await db
    .select()
    .from(inboxRules)
    .orderBy(desc(inboxRules.createdAt), asc(inboxRules.pattern))
    .limit(MAX_INBOX_RULES);
  return c.json(rows.map(toDTO), 200);
});

// --- POST /api/admin/inbox-rules ---
const createRuleRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Admin Inboxes"],
  description:
    "Create an inbound recipient rule (exact address or prefix) with action drop or auto_read. Applies to future inbound mail.",
  request: {
    body: {
      content: {
        "application/json": {
          schema: CreateInboxRuleSchema,
        },
      },
    },
  },
  responses: {
    ...json201Response(InboxRuleSchema, "Rule created"),
    400: {
      description: "Invalid pattern or rule limit reached",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "Rule already exists for (matchType, pattern)",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

adminInboxRulesRouter.openapi(createRuleRoute, async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");

  const checked = validateInboxRulePattern(body.matchType, body.pattern);
  if ("error" in checked) {
    return c.json({ error: checked.error }, 400);
  }
  const pattern = checked.pattern;
  const note = body.note && body.note.length > 0 ? body.note : null;

  const existing = await db
    .select({ id: inboxRules.id })
    .from(inboxRules)
    .where(
      and(
        eq(inboxRules.matchType, body.matchType),
        eq(inboxRules.pattern, pattern),
      ),
    )
    .limit(1);
  if (existing.length > 0) {
    return c.json(
      { error: "A rule for this recipient pattern already exists." },
      409,
    );
  }

  const currentRows = await db
    .select({ id: inboxRules.id })
    .from(inboxRules)
    .limit(MAX_INBOX_RULES);
  if (currentRows.length >= MAX_INBOX_RULES) {
    return c.json(
      { error: `Maximum of ${MAX_INBOX_RULES} inbound rules reached.` },
      400,
    );
  }

  const now = Math.floor(Date.now() / 1000);
  const inserted = await db
    .insert(inboxRules)
    .values({
      id: nanoid(),
      pattern,
      matchType: body.matchType,
      action: body.action,
      note,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();

  if (inserted.length === 0) {
    return c.json(
      { error: "A rule for this recipient pattern already exists." },
      409,
    );
  }

  return c.json(toDTO(inserted[0]), 201);
});

// --- PATCH /api/admin/inbox-rules/:id ---
const patchRuleRoute = createRoute({
  method: "patch",
  path: "/{id}",
  tags: ["Admin Inboxes"],
  description: "Update the action and/or note of an existing inbound rule.",
  request: {
    params: z.object({ id: z.string().min(1) }),
    body: {
      content: {
        "application/json": {
          schema: PatchInboxRuleSchema,
        },
      },
    },
  },
  responses: {
    ...json200Response(InboxRuleSchema, "Rule updated"),
    404: {
      description: "Rule not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

adminInboxRulesRouter.openapi(patchRuleRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const now = Math.floor(Date.now() / 1000);

  const updates: Partial<Pick<InboxRule, "action" | "note" | "updatedAt">> = {
    updatedAt: now,
  };
  if (body.action !== undefined) {
    updates.action = body.action;
  }
  if (body.note !== undefined) {
    updates.note = body.note && body.note.length > 0 ? body.note : null;
  }

  const updated = await db
    .update(inboxRules)
    .set(updates)
    .where(eq(inboxRules.id, id))
    .returning();

  if (updated.length === 0) {
    return c.json({ error: "Rule not found" }, 404);
  }

  return c.json(toDTO(updated[0]), 200);
});

// --- DELETE /api/admin/inbox-rules/:id ---
const deleteRuleRoute = createRoute({
  method: "delete",
  path: "/{id}",
  tags: ["Admin Inboxes"],
  description: "Delete an inbound recipient rule.",
  request: {
    params: z.object({ id: z.string().min(1) }),
  },
  responses: {
    ...json200Response(DeleteResponseSchema, "Rule deleted"),
    404: {
      description: "Rule not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

adminInboxRulesRouter.openapi(deleteRuleRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");

  const deleted = await db
    .delete(inboxRules)
    .where(eq(inboxRules.id, id))
    .returning({ id: inboxRules.id });

  if (deleted.length === 0) {
    return c.json({ error: "Rule not found" }, 404);
  }

  return c.json({ deleted: true as const }, 200);
});
