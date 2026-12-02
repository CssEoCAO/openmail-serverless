import {
  sqliteTable,
  text,
  integer,
  unique,
  index,
} from "drizzle-orm/sqlite-core";

export const inboxRules = sqliteTable(
  "inbox_rules",
  {
    id: text("id").primaryKey(),
    // Lowercased + trimmed. For "exact", a full recipient email address
    // (e.g. "noreply@example.com"). For "prefix", a leading recipient prefix
    // (e.g. "test-" or "dmarc@").
    pattern: text("pattern").notNull(),
    matchType: text("match_type", { enum: ["exact", "prefix"] }).notNull(),
    // "drop": silently ignore matching inbound mail without storing or rejecting.
    // "auto_read": store searchable in D1 already read, without unread count,
    // push/WebSocket notifications, webhooks, forwarding, or AI spam check.
    action: text("action", { enum: ["drop", "auto_read"] }).notNull(),
    note: text("note"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique("inbox_rules_match_type_pattern_unique").on(
      table.matchType,
      table.pattern,
    ),
    index("inbox_rules_created_at_idx").on(table.createdAt),
  ],
);

export type InboxRule = typeof inboxRules.$inferSelect;
export type NewInboxRule = typeof inboxRules.$inferInsert;
