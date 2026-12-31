import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import type { BacktestSummary, Book, Metrics, StrategySpec } from "@/lib/engine";
import type { CycleReport } from "@/paper/cycle";

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());

const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date());

const timestamps = {
  createdAt: createdAt(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdate(() => new Date()),
};

/** An agent chat. `items` is the Responses API history, replayed on every turn. */
export const conversations = sqliteTable("conversations", {
  id: id(),
  title: text("title").notNull(),
  items: text("items", { mode: "json" }).$type<ResponseInputItem[]>().notNull().default([]),
  /** idle, running, or awaiting_approval (a plan is waiting for the user). */
  status: text("status").notNull().default("idle"),
  /** Shown to demo visitors as a replay. */
  public: integer("public", { mode: "boolean" }).notNull().default(false),
  ...timestamps,
});

/**
 * What a tool call produced, for the UI to render as a card. The model only sees a compact
 * summary; the full result (equity curves, trades) lives here.
 */
export const toolRuns = sqliteTable(
  "tool_runs",
  {
    callId: text("call_id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    data: text("data", { mode: "json" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("tool_runs_conversation").on(t.conversationId)],
);

export const strategies = sqliteTable("strategies", {
  id: id(),
  conversationId: text("conversation_id").references(() => conversations.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  spec: text("spec", { mode: "json" }).$type<StrategySpec>().notNull(),
  description: text("description", { mode: "json" }).$type<string[]>().notNull(),
  backtest: text("backtest", { mode: "json" }).$type<BacktestSummary>().notNull(),
  public: integer("public", { mode: "boolean" }).notNull().default(true),
  ...timestamps,
});

/** What the backtest promised when a portfolio was deployed, to hold paper results against. */
export type Expectation = {
  start: number;
  end: number;
  metrics: Metrics;
  benchmark: { symbol: string; metrics: Metrics } | null;
};

/**
 * A paper portfolio: a virtual sub-ledger on the shared Alpaca paper account. It trades the copy
 * of the strategy taken when it was deployed, so editing or deleting the strategy later changes
 * neither what it does nor its history.
 */
export const portfolios = sqliteTable("portfolios", {
  id: id(),
  strategyId: text("strategy_id").references(() => strategies.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  /** active, paused or stopped. */
  status: text("status").notNull().default("active"),
  initialCash: real("initial_cash").notNull(),
  spec: text("spec", { mode: "json" }).$type<StrategySpec>().notNull(),
  specHash: text("spec_hash"),
  /** The engine version that produced the backtest. */
  engineVersion: text("engine_version"),
  expectation: text("expectation", { mode: "json" }).$type<Expectation>(),
  /**
   * Cash and positions in the engine's shape, so it goes straight into /v1/decide. It is always
   * the sum of the portfolio's `ledger` rows (see src/paper/ledger.ts).
   */
  book: text("book", { mode: "json" }).$type<Book>().notNull(),
  /** The closes the last decision was made on, for valuing positions. */
  marks: text("marks", { mode: "json" }).$type<Marks>(),
  /** The last bar date (unix seconds) decisions were made for. */
  lastDecidedT: integer("last_decided_t"),
  ...timestamps,
});

export type Marks = { t: number; prices: Record<string, number | null>; engineVersion?: string };

/**
 * planned: saved, never sent. submitting: being sent now, or the process died while sending.
 * unknown: sent, but we don't know whether Alpaca took it. submitted: open at Alpaca, perhaps
 * partly filled. The rest are final. partial: ended with only part of it filled. expired: never
 * reached Alpaca in time, or ran out there. skipped: we chose not to send it; `error` says why.
 */
export type OrderStatus =
  | "planned"
  | "submitting"
  | "unknown"
  | "submitted"
  | "filled"
  | "partial"
  | "canceled"
  | "rejected"
  | "expired"
  | "skipped";

export const orders = sqliteTable(
  "orders",
  {
    id: id(),
    portfolioId: text("portfolio_id")
      .notNull()
      .references(() => portfolios.id, { onDelete: "cascade" }),
    symbol: text("symbol").notNull(),
    side: text("side").$type<"buy" | "sell">().notNull(),
    /** What the engine asked for: {type: buy, dollars} / {type: sell, fraction} / {type: target, weight}. */
    intent: text("intent", { mode: "json" }).notNull(),
    reason: text("reason").notNull(),
    decidedT: integer("decided_t").notNull(),
    status: text("status").$type<OrderStatus>().notNull().default("planned"),
    /** Derived from portfolio, bar, side and symbol, so the same decision can't be sent twice. */
    clientOrderId: text("client_order_id"),
    alpacaOrderId: text("alpaca_order_id"),
    /** Ids of the sells whose proceeds pay for this buy. */
    fundedBy: text("funded_by", { mode: "json" }).$type<string[]>(),
    attempts: integer("attempts").notNull().default(0),
    qty: real("qty"),
    notional: real("notional"),
    /** Booked so far, before fees. */
    fillQty: real("fill_qty"),
    fillPrice: real("fill_price"),
    /** Filled by earlier Alpaca orders that this one replaced. */
    priorQty: real("prior_qty").notNull().default(0),
    priorCost: real("prior_cost").notNull().default(0),
    error: text("error"),
    submittedAt: integer("submitted_at", { mode: "timestamp_ms" }),
    filledAt: integer("filled_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("orders_portfolio").on(t.portfolioId),
    index("orders_status").on(t.status),
    uniqueIndex("orders_client_order_id").on(t.clientOrderId),
  ],
);

export type LedgerKind = "fill" | "fee" | "split" | "dividend" | "adjustment";

/**
 * Everything that ever changed a portfolio's book, in order. Append-only: triggers refuse updates
 * and deletes. `ref` names the event, so booking it twice fails instead of double-counting.
 */
export const ledger = sqliteTable(
  "ledger",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    portfolioId: text("portfolio_id")
      .notNull()
      .references(() => portfolios.id),
    ref: text("ref").notNull(),
    kind: text("kind").$type<LedgerKind>().notNull(),
    symbol: text("symbol"),
    /** Change in units held. */
    qty: real("qty").notNull().default(0),
    /** Change in cash. */
    cash: real("cash").notNull().default(0),
    price: real("price"),
    /** Dollar value of any fee in this row, whether it was taken in cash or in coin. */
    fee: real("fee").notNull().default(0),
    /** Profit locked in by this row: sales net of entry fees, and sale fees. */
    realized: real("realized").notNull().default(0),
    orderId: text("order_id").references(() => orders.id),
    /** The trading date it belongs to, midnight UTC in unix seconds. */
    t: integer("t").notNull(),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("ledger_ref").on(t.ref), index("ledger_portfolio").on(t.portfolioId, t.id)],
);

/** The book at each bar's close, before that close's decisions. Written once per bar. */
export const equitySnapshots = sqliteTable(
  "equity_snapshots",
  {
    portfolioId: text("portfolio_id")
      .notNull()
      .references(() => portfolios.id, { onDelete: "cascade" }),
    t: integer("t").notNull(),
    equity: real("equity").notNull(),
  },
  (t) => [primaryKey({ columns: [t.portfolioId, t.t] })],
);

/**
 * ok: agrees. pending: an open order explains it. repaired: a crypto fee was missing and has been
 * booked. explained: differs for a known reason. mismatch: needs a person.
 */
export type ReconcileStatus = "ok" | "pending" | "repaired" | "explained" | "mismatch";

export type ReconcileItem = {
  kind: "position" | "cash" | "book";
  /** The symbol, "cash", or the portfolio's name. */
  name: string;
  /** Portfolios whose books are involved. */
  portfolioIds: string[];
  book: number;
  alpaca: number;
  status: ReconcileStatus;
  note?: string;
};

/** Each comparison of every portfolio's book with the Alpaca account. */
export const reconciliations = sqliteTable("reconciliations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** The worst of its items, or `error` if Alpaca couldn't be read. */
  status: text("status").$type<ReconcileStatus | "error">().notNull(),
  items: text("items", { mode: "json" }).$type<ReconcileItem[]>().notNull().default([]),
  /** Account cash belonging to no portfolio's trading, fixed at the first reconciliation. */
  cashBaseline: real("cash_baseline"),
  error: text("error"),
  createdAt: createdAt(),
});

/** One row per cycle, so a loop that stopped running shows up. Pruned after 30 days. */
export const paperRuns = sqliteTable("paper_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  report: text("report", { mode: "json" }).$type<CycleReport>(),
});

/** Named leases, for work that must not overlap (paper trading cycles). */
export const leases = sqliteTable("leases", {
  name: text("name").primaryKey(),
  holder: text("holder").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});
