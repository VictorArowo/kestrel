// What the research protocol remembers. The server fills these in; the model can't change them.

import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { SearchSummary } from "@/lib/engine";
import type { FinalRecord, ResearchReport } from "@/lib/research";
import { conversations, strategies } from "./schema";

const now = () => new Date();

/**
 * One idea per conversation. Its dates are fixed by the first backtest and never move, and
 * `finalHash` is set at most once: that's the lock on the final test. A deleted chat leaves the
 * row behind, because its window has still been looked at.
 */
export const researchIdeas = sqliteTable("research_ideas", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  conversationId: text("conversation_id")
    .unique()
    .references(() => conversations.id, { onDelete: "set null" }),
  /** The universe of the first backtest, for spotting the same idea in another conversation. */
  symbols: text("symbols", { mode: "json" }).$type<string[]>().notNull(),
  /** Dates are YYYY-MM-DD. */
  start: text("start").notNull(),
  researchEnd: text("research_end").notNull(),
  finalStart: text("final_start").notNull(),
  finalEnd: text("final_end").notNull(),
  /** The one strategy the final test was spent on. */
  finalHash: text("final_hash"),
  finalOpenedAt: integer("final_opened_at", { mode: "timestamp_ms" }),
  final: text("final", { mode: "json" }).$type<FinalRecord>(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(now),
});

/**
 * Every distinct strategy and period an idea has been tried with, each grid combination included.
 * The number of rows is the trial count.
 */
export const researchTrials = sqliteTable(
  "research_trials",
  {
    ideaId: text("idea_id")
      .notNull()
      .references(() => researchIdeas.id, { onDelete: "cascade" }),
    strategyHash: text("strategy_hash").notNull(),
    start: text("start").notNull(),
    end: text("end").notNull(),
    /** backtest or optimize. */
    source: text("source").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.ideaId, t.strategyHash, t.start, t.end] })],
);

/** Parameter searches, so the final test can check how tuning did out of sample. */
export const researchSearches = sqliteTable(
  "research_searches",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    ideaId: text("idea_id")
      .notNull()
      .references(() => researchIdeas.id, { onDelete: "cascade" }),
    strategyHashes: text("strategy_hashes", { mode: "json" }).$type<string[]>().notNull(),
    result: text("result", { mode: "json" }).$type<SearchSummary>().notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(now),
  },
  (t) => [index("research_searches_idea").on(t.ideaId)],
);

/**
 * The evidence behind a saved strategy. Strategies saved before the locked final test existed
 * have no row here.
 */
export const strategyResearch = sqliteTable(
  "strategy_research",
  {
    strategyId: text("strategy_id")
      .primaryKey()
      .references(() => strategies.id, { onDelete: "cascade" }),
    ideaId: text("idea_id").references(() => researchIdeas.id, { onDelete: "set null" }),
    strategyHash: text("strategy_hash").notNull(),
    report: text("report", { mode: "json" }).$type<ResearchReport>().notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(now),
  },
  (t) => [index("strategy_research_idea").on(t.ideaId)],
);
