-- Paper trading gets an order state machine and a ledger, and each portfolio gets its own copy of
-- the strategy it trades. Hand-edited: drizzle-kit writes the tables, but not how existing rows
-- move into them.
--
-- libSQL's migrator turns foreign keys off and runs all of this in one transaction, so dropping
-- `portfolios` below doesn't cascade into orders and equity, and a failure changes nothing.
CREATE TABLE `ledger` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`portfolio_id` text NOT NULL,
	`ref` text NOT NULL,
	`kind` text NOT NULL,
	`symbol` text,
	`qty` real DEFAULT 0 NOT NULL,
	`cash` real DEFAULT 0 NOT NULL,
	`price` real,
	`fee` real DEFAULT 0 NOT NULL,
	`realized` real DEFAULT 0 NOT NULL,
	`order_id` text,
	`t` integer NOT NULL,
	`note` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`portfolio_id`) REFERENCES `portfolios`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_ref` ON `ledger` (`ref`);--> statement-breakpoint
CREATE INDEX `ledger_portfolio` ON `ledger` (`portfolio_id`,`id`);--> statement-breakpoint
CREATE TABLE `paper_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`report` text
);
--> statement-breakpoint
CREATE TABLE `reconciliations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`status` text NOT NULL,
	`items` text DEFAULT '[]' NOT NULL,
	`cash_baseline` real,
	`error` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `__new_portfolios` (
	`id` text PRIMARY KEY NOT NULL,
	`strategy_id` text,
	`name` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`initial_cash` real NOT NULL,
	`spec` text NOT NULL,
	`spec_hash` text,
	`engine_version` text,
	`expectation` text,
	`book` text NOT NULL,
	`marks` text,
	`last_decided_t` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`strategy_id`) REFERENCES `strategies`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
-- Existing portfolios keep trading the strategy as it stands now.
INSERT INTO `__new_portfolios` (`id`, `strategy_id`, `name`, `status`, `initial_cash`, `spec`, `spec_hash`, `engine_version`, `expectation`, `book`, `last_decided_t`, `created_at`, `updated_at`)
SELECT p.`id`, s.`id`, p.`name`, p.`status`, p.`initial_cash`, coalesce(s.`spec`, '{}'),
	json_extract(s.`backtest`, '$.strategy_hash'),
	json_extract(s.`backtest`, '$.engine_version'),
	CASE WHEN json_type(s.`backtest`, '$.metrics') = 'object' THEN json_object(
		'start', json_extract(s.`backtest`, '$.start'),
		'end', json_extract(s.`backtest`, '$.end'),
		'metrics', json(json_extract(s.`backtest`, '$.metrics')),
		'benchmark', CASE WHEN json_type(s.`backtest`, '$.benchmark') = 'object' THEN json_object(
			'symbol', json_extract(s.`backtest`, '$.benchmark.symbol'),
			'metrics', json(json_extract(s.`backtest`, '$.benchmark.metrics'))) END) END,
	p.`book`, p.`last_decided_t`, p.`created_at`, p.`updated_at`
FROM `portfolios` p LEFT JOIN `strategies` s ON s.`id` = p.`strategy_id`;
--> statement-breakpoint
DROP TABLE `portfolios`;
--> statement-breakpoint
ALTER TABLE `__new_portfolios` RENAME TO `portfolios`;
--> statement-breakpoint
CREATE TABLE `__new_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`portfolio_id` text NOT NULL,
	`symbol` text NOT NULL,
	`side` text NOT NULL,
	`intent` text NOT NULL,
	`reason` text NOT NULL,
	`decided_t` integer NOT NULL,
	`status` text DEFAULT 'planned' NOT NULL,
	`client_order_id` text,
	`alpaca_order_id` text,
	`funded_by` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`qty` real,
	`notional` real,
	`fill_qty` real,
	`fill_price` real,
	`prior_qty` real DEFAULT 0 NOT NULL,
	`prior_cost` real DEFAULT 0 NOT NULL,
	`error` text,
	`submitted_at` integer,
	`filled_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`portfolio_id`) REFERENCES `portfolios`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- Orders used to be sent with their own id as the client order id. `pending` meant a crash while
-- sending, so ask Alpaca what became of it. The other statuses moved to `submitted` were recorded
-- as final while the order was still alive.
INSERT INTO `__new_orders` (`id`, `portfolio_id`, `symbol`, `side`, `intent`, `reason`, `decided_t`, `status`, `client_order_id`, `alpaca_order_id`, `attempts`, `qty`, `notional`, `fill_qty`, `fill_price`, `error`, `submitted_at`, `filled_at`, `created_at`)
SELECT `id`, `portfolio_id`, `symbol`, `side`, `intent`, `reason`, `decided_t`,
	CASE
		WHEN `status` = 'pending' THEN 'unknown'
		WHEN `status` IN ('replaced', 'pending_cancel', 'pending_replace', 'done_for_day', 'stopped', 'suspended') AND `alpaca_order_id` IS NOT NULL THEN 'submitted'
		ELSE `status`
	END,
	`id`, `alpaca_order_id`, 1, `qty`, `notional`, `fill_qty`, `fill_price`, `error`, `submitted_at`, `filled_at`, `created_at`
FROM `orders`;
--> statement-breakpoint
DROP TABLE `orders`;
--> statement-breakpoint
ALTER TABLE `__new_orders` RENAME TO `orders`;
--> statement-breakpoint
CREATE INDEX `orders_portfolio` ON `orders` (`portfolio_id`);
--> statement-breakpoint
CREATE INDEX `orders_status` ON `orders` (`status`);
--> statement-breakpoint
CREATE UNIQUE INDEX `orders_client_order_id` ON `orders` (`client_order_id`);
--> statement-breakpoint
-- Start the ledger with the fills already booked, exactly as they were booked: no crypto fee. The
-- first reconciliation compares the result with Alpaca and books the missing fee as an adjustment.
-- Stock fills are dated in New York; every session falls on one date at a fixed UTC-5.
INSERT INTO `ledger` (`portfolio_id`, `ref`, `kind`, `symbol`, `qty`, `cash`, `price`, `order_id`, `t`, `note`, `created_at`)
SELECT `portfolio_id`, 'fill:' || `id` || ':imported', 'fill', `symbol`,
	CASE WHEN `side` = 'buy' THEN `fill_qty` ELSE -`fill_qty` END,
	CASE WHEN `side` = 'buy' THEN -(`fill_qty` * `fill_price`) ELSE `fill_qty` * `fill_price` END,
	`fill_price`, `id`,
	CAST(strftime('%s', coalesce(`filled_at`, `submitted_at`, `created_at`) / 1000 - iif(instr(`symbol`, '/') > 0, 0, 18000), 'unixepoch', 'start of day') AS INTEGER),
	'Booked before the ledger existed.',
	CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM `orders` WHERE `fill_qty` > 0 AND `fill_price` > 0
ORDER BY coalesce(`filled_at`, `submitted_at`, `created_at`), `created_at`, `id`;
--> statement-breakpoint
-- Positions were dated by the close they were decided on. Date them by the opening fill instead,
-- as the backtest does.
UPDATE `portfolios` SET `book` = json_set(`book`, '$.positions', (
	SELECT json_group_object(pos.key, json_set(pos.value, '$.entry_t', coalesce((
		SELECT min(l.`t`) FROM `orders` o JOIN `ledger` l ON l.`order_id` = o.`id`
		WHERE o.`portfolio_id` = `portfolios`.`id` AND o.`symbol` = pos.key AND o.`side` = 'buy'
			AND o.`decided_t` = json_extract(pos.value, '$.entry_t')
	), json_extract(pos.value, '$.entry_t'))))
	FROM json_each(`portfolios`.`book`, '$.positions') pos
)) WHERE json_type(`book`, '$.positions') = 'object';
--> statement-breakpoint
CREATE TRIGGER `ledger_no_update` BEFORE UPDATE ON `ledger` BEGIN SELECT RAISE(ABORT, 'the ledger is append-only'); END;
--> statement-breakpoint
CREATE TRIGGER `ledger_no_delete` BEFORE DELETE ON `ledger` BEGIN SELECT RAISE(ABORT, 'the ledger is append-only'); END;
