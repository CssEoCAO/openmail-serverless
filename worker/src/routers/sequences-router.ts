import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { eq, and, inArray, isNull, or } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { inboxFilter, type AllowedInboxes } from "../lib/inbox-permissions";
import { canReadTemplate, templateCanSendFrom } from "../lib/template-access";
import { nanoid } from "nanoid";
import { sequences } from "../db/sequences.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { emailTemplates } from "../db/email-templates.schema";
import { people } from "../db/people.schema";
import { json200Response, json201Response } from "../lib/helpers";
import {
  enrollPersonInSequence,
  MAX_SEQUENCE_DELAY_HOURS,
  MAX_SEQUENCE_STEPS,
} from "../lib/enroll-sequence";
import { cancelEnrollmentSteps } from "../lib/cancel-sequence";
import type { Variables } from "../variables";
import { bearerSecurity } from "../lib/openapi-auth";
import {
  templateValueSchema,
  templateVariablesSchema,
} from "../lib/template-variables-schema";

export const sequencesRouter = new OpenAPIHono<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>();

// --- Zod Schemas ---

const ErrorSchema = z.object({ error: z.string() });

const SequenceStepSchema = z.object({
  order: z.number().int().min(1).max(MAX_SEQUENCE_STEPS),
  templateSlug: z.string().min(1).max(200),
  delayHours: z.number().int().min(0).max(MAX_SEQUENCE_DELAY_HOURS),
});

const SequenceStepsInputSchema = z
  .array(SequenceStepSchema)
  .min(1)
  .max(MAX_SEQUENCE_STEPS)
  .refine(
    (steps) => new Set(steps.map((step) => step.order)).size === steps.length,
    { message: "Step order values must be unique" },
  );

const SequenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  steps: z.array(SequenceStepSchema),
  fromAddress: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const CreateSequenceSchema = z.object({
  name: z.string().min(1).max(200),
  steps: SequenceStepsInputSchema,
  fromAddress: z.string().email().nullable().optional(),
});

const EnrollSchema = z
  .object({
    personId: z.string().optional(),
    personEmail: z.string().email().optional(),
    fromAddress: z.string().email(),
    variables: templateVariablesSchema.optional().default({}),
    skipSteps: z
      .array(z.number().int().min(1).max(MAX_SEQUENCE_STEPS))
      .max(MAX_SEQUENCE_STEPS)
      .refine((orders) => new Set(orders).size === orders.length, {
        message: "skipSteps must contain unique step orders",
      })
      .optional()
      .default([]),
    delayOverrides: z
      .record(
        z.string().regex(/^\d{1,9}$/),
        z.number().int().min(0).max(MAX_SEQUENCE_DELAY_HOURS),
      )
      .refine(
        (overrides) => Object.keys(overrides).length <= MAX_SEQUENCE_STEPS,
        {
          message: `delayOverrides supports at most ${MAX_SEQUENCE_STEPS} steps`,
        },
      )
      .optional()
      .default({}),
  })
  .refine((data) => data.personId || data.personEmail, {
    message: "Either personId or personEmail must be provided",
  });

const EnrollmentSchema = z.object({
  id: z.string(),
  sequenceId: z.string(),
  personId: z.string(),
  fromAddress: z.string().email().openapi({
    description: "Sender identity used for all steps in this enrollment.",
  }),
  status: z.string(),
  variables: z.record(z.string(), templateValueSchema).openapi({
    description:
      "Template variables for this enrollment. API responses return a parsed object (stored as JSON in the database). Values may be nested arrays/objects for `{{#section}}` bodies.",
  }),
  enrolledAt: z.number(),
  cancelledAt: z.number().nullable(),
});

const SequenceEmailSchema = z.object({
  id: z.string(),
  enrollmentId: z.string(),
  stepOrder: z.number(),
  templateSlug: z.string(),
  scheduledAt: z.number(),
  status: z.string(),
  sentAt: z.number().nullable(),
  sentEmailId: z.string().nullable(),
});

type ParsedStep = z.infer<typeof SequenceStepSchema>;
type SequenceRow = typeof sequences.$inferSelect;

async function filterReadableSequences(
  db: DrizzleD1Database<any>,
  allowed: AllowedInboxes,
  rows: SequenceRow[],
) {
  const parsed = rows.map((r) => ({
    ...r,
    steps: JSON.parse(r.steps) as ParsedStep[],
  }));
  if (allowed.isAdmin || parsed.length === 0) {
    return parsed;
  }

  const bySequenceScope = parsed.filter((seq) =>
    canReadTemplate(allowed, seq.fromAddress),
  );
  if (bySequenceScope.length === 0) {
    return [];
  }

  const uniqueSlugs = Array.from(
    new Set(
      bySequenceScope.flatMap((seq) => seq.steps.map((s) => s.templateSlug)),
    ),
  );
  if (uniqueSlugs.length === 0) {
    return bySequenceScope;
  }

  const templateRows = await db
    .select({
      slug: emailTemplates.slug,
      fromAddress: emailTemplates.fromAddress,
    })
    .from(emailTemplates)
    .where(inArray(emailTemplates.slug, uniqueSlugs));
  const templatesBySlug = new Map(
    templateRows.map((t) => [t.slug, t.fromAddress]),
  );

  return bySequenceScope.filter((seq) =>
    seq.steps.every((step) => {
      if (!templatesBySlug.has(step.templateSlug)) return false;
      return canReadTemplate(allowed, templatesBySlug.get(step.templateSlug)!);
    }),
  );
}

// --- LIST sequences ---
const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Sequences"],
  description: "List sequences visible to the caller.",
  responses: {
    ...json200Response(z.array(SequenceSchema), "List of sequences"),
  },
});

sequencesRouter.openapi(listRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  let rows: SequenceRow[];
  if (allowed.isAdmin) {
    rows = await db.select().from(sequences).orderBy(sequences.createdAt);
  } else if (allowed.inboxes.length === 0) {
    rows = await db
      .select()
      .from(sequences)
      .where(isNull(sequences.fromAddress))
      .orderBy(sequences.createdAt);
  } else {
    rows = await db
      .select()
      .from(sequences)
      .where(
        or(
          isNull(sequences.fromAddress),
          inArray(sequences.fromAddress, allowed.inboxes),
        ),
      )
      .orderBy(sequences.createdAt);
  }
  const result = await filterReadableSequences(db, allowed, rows);
  return c.json(result, 200);
});

// --- GET single sequence ---
const getRoute = createRoute({
  method: "get",
  path: "/{id}",
  tags: ["Sequences"],
  description: "Get a sequence by ID.",
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    ...json200Response(SequenceSchema, "Sequence details"),
  },
});

sequencesRouter.openapi(getRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const { id } = c.req.valid("param");
  const rows = await db
    .select()
    .from(sequences)
    .where(eq(sequences.id, id))
    .limit(1);

  if (rows.length === 0) {
    return c.json({ error: "Sequence not found" }, 404);
  }

  const visible = await filterReadableSequences(db, allowed, rows);
  if (visible.length === 0) {
    return c.json({ error: "Sequence not found" }, 404);
  }

  return c.json(visible[0], 200);
});

// --- CREATE sequence ---
const createSequenceRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Sequences"],
  description: "Create a new sequence.",
  request: {
    body: {
      content: {
        "application/json": { schema: CreateSequenceSchema },
      },
    },
  },
  responses: {
    ...json201Response(SequenceSchema, "Sequence created"),
  },
});

sequencesRouter.openapi(createSequenceRoute, async (c) => {
  const db = c.get("db");
  const { name, steps, fromAddress } = c.req.valid("json");
  const canonicalFromAddress =
    fromAddress == null ? null : fromAddress.trim().toLowerCase();
  const now = Math.floor(Date.now() / 1000);

  // Validate that all template slugs exist and are compatible with sequence scope
  for (const step of steps) {
    const tmpl = await db
      .select({
        id: emailTemplates.id,
        fromAddress: emailTemplates.fromAddress,
      })
      .from(emailTemplates)
      .where(eq(emailTemplates.slug, step.templateSlug))
      .limit(1);
    if (tmpl.length === 0) {
      return c.json(
        { error: `Template "${step.templateSlug}" not found` },
        400,
      );
    }
    if (
      canonicalFromAddress !== null &&
      !templateCanSendFrom(tmpl[0].fromAddress, canonicalFromAddress)
    ) {
      return c.json(
        {
          error: `Template "${step.templateSlug}" belongs to another inbox`,
        },
        400,
      );
    }
  }

  const id = nanoid();
  const row = {
    id,
    name,
    steps: JSON.stringify(steps),
    fromAddress: canonicalFromAddress,
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(sequences).values(row);

  return c.json({ ...row, steps }, 201);
});

// --- UPDATE sequence ---
const updateRoute = createRoute({
  method: "put",
  path: "/{id}",
  tags: ["Sequences"],
  description: "Update a sequence.",
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            name: z.string().min(1).max(200).optional(),
            steps: SequenceStepsInputSchema.optional(),
            fromAddress: z.string().email().nullable().optional(),
          }),
        },
      },
    },
  },
  responses: {
    ...json200Response(SequenceSchema, "Sequence updated"),
  },
});

sequencesRouter.openapi(updateRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const now = Math.floor(Date.now() / 1000);

  const existing = await db
    .select()
    .from(sequences)
    .where(eq(sequences.id, id))
    .limit(1);

  if (existing.length === 0) {
    return c.json({ error: "Sequence not found" }, 404);
  }

  const effectiveFromAddress =
    body.fromAddress === undefined
      ? existing[0].fromAddress
      : body.fromAddress === null
        ? null
        : body.fromAddress.trim().toLowerCase();
  const effectiveSteps: ParsedStep[] =
    body.steps ?? (JSON.parse(existing[0].steps) as ParsedStep[]);

  // Validate template slugs if steps or fromAddress are being updated
  if (body.steps || body.fromAddress !== undefined) {
    for (const step of effectiveSteps) {
      const tmpl = await db
        .select({
          id: emailTemplates.id,
          fromAddress: emailTemplates.fromAddress,
        })
        .from(emailTemplates)
        .where(eq(emailTemplates.slug, step.templateSlug))
        .limit(1);
      if (tmpl.length === 0) {
        return c.json(
          { error: `Template "${step.templateSlug}" not found` },
          400,
        );
      }
      if (
        effectiveFromAddress !== null &&
        !templateCanSendFrom(tmpl[0].fromAddress, effectiveFromAddress)
      ) {
        return c.json(
          {
            error: `Template "${step.templateSlug}" belongs to another inbox`,
          },
          400,
        );
      }
    }
  }

  const updates: Record<string, any> = { updatedAt: now };
  if (body.name) updates.name = body.name;
  if (body.steps) updates.steps = JSON.stringify(body.steps);
  if (body.fromAddress !== undefined)
    updates.fromAddress = effectiveFromAddress;

  await db.update(sequences).set(updates).where(eq(sequences.id, id));

  const updated = await db
    .select()
    .from(sequences)
    .where(eq(sequences.id, id))
    .limit(1);

  return c.json({ ...updated[0], steps: JSON.parse(updated[0].steps) }, 200);
});

// --- DELETE sequence ---
const deleteRoute = createRoute({
  method: "delete",
  path: "/{id}",
  tags: ["Sequences"],
  description: "Delete a sequence (only if no active enrollments).",
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    ...json200Response(z.object({ success: z.boolean() }), "Sequence deleted"),
    400: {
      description: "Sequence has active enrollments",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

sequencesRouter.openapi(deleteRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");

  // Check for active enrollments
  const active = await db
    .select({ id: sequenceEnrollments.id })
    .from(sequenceEnrollments)
    .where(
      and(
        eq(sequenceEnrollments.sequenceId, id),
        eq(sequenceEnrollments.status, "active"),
      ),
    )
    .limit(1);

  if (active.length > 0) {
    return c.json(
      { error: "Cannot delete sequence with active enrollments" },
      400,
    );
  }

  await db.delete(sequences).where(eq(sequences.id, id));
  return c.json({ success: true }, 200);
});

// --- ENROLL a person ---
const enrollRoute = createRoute({
  method: "post",
  path: "/{id}/enroll",
  tags: ["Sequences"],
  security: bearerSecurity,
  description:
    "Enroll a person into a sequence. Computes all scheduled send times upfront.",
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": { schema: EnrollSchema },
      },
    },
  },
  responses: {
    ...json201Response(
      z.object({
        enrollment: EnrollmentSchema,
        scheduledEmails: z.array(SequenceEmailSchema),
      }),
      "Person enrolled",
    ),
    400: {
      description:
        "Person already in an active sequence, or all steps were skipped",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Sequence or person not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

sequencesRouter.openapi(enrollRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const input = c.req.valid("json");

  const result = await enrollPersonInSequence({
    db,
    env: c.env,
    sequenceId: id,
    input,
    allowed: c.get("allowedInboxes")!,
  });

  if (!result.ok) {
    const status =
      result.code === "SEQUENCE_NOT_FOUND" || result.code === "PERSON_NOT_FOUND"
        ? 404
        : 400;
    return c.json({ error: result.message }, status);
  }

  return c.json(
    {
      enrollment: result.enrollment,
      scheduledEmails: result.scheduledEmails,
    },
    201,
  );
});

// --- GET enrollment for a person ---
const getEnrollmentRoute = createRoute({
  method: "get",
  path: "/people/{personId}/enrollment",
  tags: ["Sequences"],
  description: "Get active enrollment and scheduled emails for a person.",
  request: {
    params: z.object({ personId: z.string() }),
  },
  responses: {
    ...json200Response(
      z.object({
        enrollment: EnrollmentSchema.nullable(),
        scheduledEmails: z.array(SequenceEmailSchema),
        sequenceName: z.string().nullable(),
      }),
      "Enrollment details",
    ),
  },
});

sequencesRouter.openapi(getEnrollmentRoute, async (c) => {
  const db = c.get("db");
  const { personId } = c.req.valid("param");
  const allowed = c.get("allowedInboxes")!;

  const enrollments = await db
    .select()
    .from(sequenceEnrollments)
    .where(
      and(
        eq(sequenceEnrollments.personId, personId),
        eq(sequenceEnrollments.status, "active"),
        inboxFilter(allowed, sequenceEnrollments.fromAddress),
      ),
    )
    .limit(1);

  if (enrollments.length === 0) {
    return c.json(
      { enrollment: null, scheduledEmails: [], sequenceName: null },
      200,
    );
  }

  const enrollment = enrollments[0];

  const emails = await db
    .select()
    .from(sequenceEmails)
    .where(eq(sequenceEmails.enrollmentId, enrollment.id))
    .orderBy(sequenceEmails.stepOrder);

  // Get sequence name
  const seqRow = await db
    .select({ name: sequences.name })
    .from(sequences)
    .where(eq(sequences.id, enrollment.sequenceId))
    .limit(1);

  return c.json(
    {
      enrollment: {
        ...enrollment,
        variables: JSON.parse(enrollment.variables),
      },
      scheduledEmails: emails,
      sequenceName: seqRow[0]?.name ?? null,
    },
    200,
  );
});

// --- CANCEL enrollment ---
const cancelEnrollmentRoute = createRoute({
  method: "delete",
  path: "/enrollments/{enrollmentId}",
  tags: ["Sequences"],
  description: "Manually cancel an enrollment.",
  request: {
    params: z.object({ enrollmentId: z.string() }),
  },
  responses: {
    ...json200Response(
      z.object({ success: z.boolean() }),
      "Enrollment cancelled",
    ),
  },
});

sequencesRouter.openapi(cancelEnrollmentRoute, async (c) => {
  const db = c.get("db");
  const { enrollmentId } = c.req.valid("param");
  const now = Math.floor(Date.now() / 1000);

  const rows = await db
    .select()
    .from(sequenceEnrollments)
    .where(
      and(
        eq(sequenceEnrollments.id, enrollmentId),
        inboxFilter(c.get("allowedInboxes")!, sequenceEnrollments.fromAddress),
      ),
    )
    .limit(1);

  if (rows.length === 0) {
    return c.json({ error: "Enrollment not found" }, 404);
  }

  if (rows[0].status !== "active") {
    return c.json({ error: "Enrollment is not active" }, 400);
  }

  const cancelled = await db
    .update(sequenceEnrollments)
    .set({ status: "cancelled", cancelledAt: now })
    .where(
      and(
        eq(sequenceEnrollments.id, enrollmentId),
        eq(sequenceEnrollments.status, "active"),
      ),
    )
    .returning({ id: sequenceEnrollments.id });
  if (cancelled.length === 0) {
    return c.json({ error: "Enrollment is not active" }, 400);
  }
  await cancelEnrollmentSteps(db, enrollmentId);

  return c.json({ success: true }, 200);
});

// --- LIST enrollments for a sequence ---
const listEnrollmentsRoute = createRoute({
  method: "get",
  path: "/{id}/enrollments",
  tags: ["Sequences"],
  description: "List all enrollments for a sequence.",
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    ...json200Response(
      z.array(
        EnrollmentSchema.extend({
          personEmail: z.string(),
          personName: z.string().nullable(),
          totalSteps: z.number(),
          sentSteps: z.number(),
        }),
      ),
      "Enrollment list",
    ),
  },
});

sequencesRouter.openapi(listEnrollmentsRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const allowed = c.get("allowedInboxes")!;

  const enrollments = await db
    .select()
    .from(sequenceEnrollments)
    .where(
      and(
        eq(sequenceEnrollments.sequenceId, id),
        inboxFilter(allowed, sequenceEnrollments.fromAddress),
      ),
    )
    .orderBy(sequenceEnrollments.enrolledAt);

  const result = [];
  for (const enrollment of enrollments) {
    // Get person info
    const personRow = await db
      .select({ email: people.email, name: people.name })
      .from(people)
      .where(eq(people.id, enrollment.personId))
      .limit(1);

    // Get email counts
    const emailRows = await db
      .select({ status: sequenceEmails.status })
      .from(sequenceEmails)
      .where(eq(sequenceEmails.enrollmentId, enrollment.id));

    result.push({
      ...enrollment,
      variables: JSON.parse(enrollment.variables),
      personEmail: personRow[0]?.email ?? "unknown",
      personName: personRow[0]?.name ?? null,
      totalSteps: emailRows.length,
      // 'suppressed' is a completed-but-not-delivered terminal state —
      // count it toward sentSteps so completed-via-suppression enrollments
      // show full progress in the UI.
      sentSteps: emailRows.filter(
        (e) => e.status === "sent" || e.status === "suppressed",
      ).length,
    });
  }

  return c.json(result, 200);
});
