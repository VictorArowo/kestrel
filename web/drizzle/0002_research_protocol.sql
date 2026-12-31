CREATE TABLE `research_ideas` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text,
	`symbols` text NOT NULL,
	`start` text NOT NULL,
	`research_end` text NOT NULL,
	`final_start` text NOT NULL,
	`final_end` text NOT NULL,
	`final_hash` text,
	`final_opened_at` integer,
	`final` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `research_ideas_conversation_id_unique` ON `research_ideas` (`conversation_id`);--> statement-breakpoint
CREATE TABLE `research_searches` (
	`id` text PRIMARY KEY NOT NULL,
	`idea_id` text NOT NULL,
	`strategy_hashes` text NOT NULL,
	`result` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`idea_id`) REFERENCES `research_ideas`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `research_searches_idea` ON `research_searches` (`idea_id`);--> statement-breakpoint
CREATE TABLE `research_trials` (
	`idea_id` text NOT NULL,
	`strategy_hash` text NOT NULL,
	`start` text NOT NULL,
	`end` text NOT NULL,
	`source` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`idea_id`, `strategy_hash`, `start`, `end`),
	FOREIGN KEY (`idea_id`) REFERENCES `research_ideas`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `strategy_research` (
	`strategy_id` text PRIMARY KEY NOT NULL,
	`idea_id` text,
	`strategy_hash` text NOT NULL,
	`report` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`strategy_id`) REFERENCES `strategies`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`idea_id`) REFERENCES `research_ideas`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `strategy_research_idea` ON `strategy_research` (`idea_id`);