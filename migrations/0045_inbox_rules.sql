CREATE TABLE `inbox_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`pattern` text NOT NULL,
	`match_type` text NOT NULL,
	`action` text NOT NULL,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `inbox_rules_created_at_idx` ON `inbox_rules` (`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `inbox_rules_match_type_pattern_unique` ON `inbox_rules` (`match_type`,`pattern`);