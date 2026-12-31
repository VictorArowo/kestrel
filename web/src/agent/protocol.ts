// The research protocol: which dates an idea may be researched on, how many variants it has been
// through, and its single final test. The tools go through here, so the rules hold whatever the
// model asks for. docs/method.md explains why they are what they are.

import { and, count, desc, eq, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import { db, researchIdeas, researchSearches, researchTrials, strategyResearch } from "@/db";
import {
  engine,
  type OptimizeResponse,
  type SearchSummary,
  type WalkForwardSummary,
  type Windows,
  summarize,
  summarizeSearch,
} from "@/lib/engine";
import { type FinalRecord, type FinalStatus, type ResearchReport, type ResearchState, sameWindow, similarUniverse } from "@/lib/research";

export type Idea = typeof researchIdeas.$inferSelect;

/** A rule of the protocol said no. The message is for the model to act on. */
export class ProtocolError extends Error {}

/** Before an idea has dates, assume the longest history, which reserves the most. */
const EARLIEST_START = "2016-01-01";

export async function findIdea(conversationId: string): Promise<Idea | undefined> {
  return db.query.researchIdeas.findFirst({ where: eq(researchIdeas.conversationId, conversationId) });
}

/** The conversation's idea, fixing its dates if this is the first backtest. */
export async function openIdea(conversationId: string, symbols: string[], start: string, end?: string | null): Promise<Idea> {
  const existing = await findIdea(conversationId);
  if (existing) return existing;
  const w = await engine.reserve(start, end);
  await db
    .insert(researchIdeas)
    .values({
      conversationId,
      symbols,
      start: w.start,
      researchEnd: w.research_end,
      finalStart: w.final_start,
      finalEnd: w.final_end,
    })
    // Two backtests in one step race to be first; whoever wins fixes the dates for both.
    .onConflictDoNothing({ target: researchIdeas.conversationId });
  return (await findIdea(conversationId))!;
}

/** The latest date the model may see: the end of research, or what it would be. */
export async function visibleUntil(conversationId: string): Promise<string> {
  const idea = await findIdea(conversationId);
  return idea?.researchEnd ?? (await engine.reserve(EARLIEST_START)).research_end;
}

/** Cuts a requested period off at the end of research. */
export function clampPeriod(idea: Idea, start: string, end?: string | null): { start: string; end: string } {
  const last = end && end < idea.researchEnd ? end : idea.researchEnd;
  if (start >= last) {
    throw new ProtocolError(
      `research on this idea ends on ${idea.researchEnd}; the dates after that are locked for the final test, so start earlier`,
    );
  }
  return { start, end: last };
}

export async function trialCount(ideaId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(researchTrials).where(eq(researchTrials.ideaId, ideaId));
  return row.n;
}

/** How many trials there will be once this one is recorded. Repeating an old one adds nothing. */
export async function trialsIncluding(ideaId: string, strategyHash: string, period: { start: string; end: string }): Promise<number> {
  const seen = await db.query.researchTrials.findFirst({
    where: and(
      eq(researchTrials.ideaId, ideaId),
      eq(researchTrials.strategyHash, strategyHash),
      eq(researchTrials.start, period.start),
      eq(researchTrials.end, period.end),
    ),
    columns: { ideaId: true },
  });
  return (await trialCount(ideaId)) + (seen ? 0 : 1);
}

export async function recordTrials(
  ideaId: string,
  source: "backtest" | "optimize",
  strategyHashes: string[],
  period: { start: string; end: string },
): Promise<number> {
  // Well under SQLite's limit on bound values per statement.
  for (let i = 0; i < strategyHashes.length; i += 100) {
    await db
      .insert(researchTrials)
      .values(strategyHashes.slice(i, i + 100).map((strategyHash) => ({ ideaId, strategyHash, ...period, source })))
      .onConflictDoNothing();
  }
  return trialCount(ideaId);
}

export async function recordSearch(ideaId: string, r: OptimizeResponse): Promise<SearchSummary> {
  const result = summarizeSearch(r);
  await db.insert(researchSearches).values({ ideaId, strategyHashes: r.strategy_hashes, result });
  return result;
}

/** The latest search that tried this exact strategy, if it came out of one. */
async function searchBehind(ideaId: string, strategyHash: string): Promise<SearchSummary | null> {
  const searches = await db
    .select()
    .from(researchSearches)
    .where(eq(researchSearches.ideaId, ideaId))
    .orderBy(desc(researchSearches.createdAt));
  return searches.find((s) => s.strategyHashes.includes(strategyHash))?.result ?? null;
}

/**
 * Final tests already run in other conversations on much the same symbols and dates. They aren't
 * blocked, but each one makes this window a little less unseen.
 */
export async function earlierFinalTests(idea: Idea): Promise<number> {
  const others = await db
    .select()
    .from(researchIdeas)
    .where(
      and(
        ne(researchIdeas.id, idea.id),
        isNotNull(researchIdeas.final),
        idea.finalOpenedAt ? lt(researchIdeas.finalOpenedAt, idea.finalOpenedAt) : undefined,
      ),
    );
  return others.filter(
    (o) =>
      similarUniverse(o.symbols, idea.symbols) &&
      sameWindow({ start: o.finalStart, end: o.finalEnd }, { start: idea.finalStart, end: idea.finalEnd }),
  ).length;
}

export function windowsOf(idea: Idea): Windows {
  return { start: idea.start, research_end: idea.researchEnd, final_start: idea.finalStart, final_end: idea.finalEnd };
}

function finalStatus(idea: Idea, strategyHash: string): FinalStatus {
  if (!idea.finalHash) return "locked";
  return idea.finalHash === strategyHash ? "tested" : "used";
}

export async function stateOf(idea: Idea, strategyHash: string, trials?: number): Promise<ResearchState> {
  return {
    windows: windowsOf(idea),
    trials: trials ?? (await trialCount(idea.id)),
    final_status: finalStatus(idea, strategyHash),
    earlier_final_tests: await earlierFinalTests(idea),
  };
}

export async function reportOn(idea: Idea, strategyHash: string): Promise<ResearchReport> {
  const state = await stateOf(idea, strategyHash);
  const tested = state.final_status === "tested";
  return {
    ...state,
    record: tested ? idea.final : null,
    // The verdict was reached at the trial count of the day, not today's.
    trials: tested && idea.final ? idea.final.trials : state.trials,
    search: await searchBehind(idea.id, strategyHash),
  };
}

/** A crashed run leaves the lock taken with nothing to show. After this long it can be retried. */
const STUCK_AFTER_MS = 10 * 60_000;

/**
 * Opens the locked window for one strategy, once per idea. The lock is taken before the engine
 * runs, so two calls can't both look. If the engine fails, nothing was seen and the lock is given
 * back; once a result exists it's permanent.
 */
export async function runFinalTest(idea: Idea, strategy: unknown, strategyHash: string): Promise<ResearchReport> {
  if (idea.final) {
    throw new ProtocolError(
      idea.finalHash === strategyHash
        ? `this strategy already had its final test; the verdict was "${idea.final.verdict.label}" and it stands`
        : "the final test for this idea was already used on another version; it can't be run again, and this version can only be reported as 'final test already used'",
    );
  }
  const tried = await db.query.researchTrials.findFirst({
    where: and(eq(researchTrials.ideaId, idea.id), eq(researchTrials.strategyHash, strategyHash)),
    columns: { ideaId: true },
  });
  if (!tried) {
    throw new ProtocolError("backtest exactly this strategy on the research period first; the final test only takes a version that has been researched");
  }

  const openedAt = new Date();
  const [claimed] = await db
    .update(researchIdeas)
    .set({ finalHash: strategyHash, finalOpenedAt: openedAt })
    .where(
      and(
        eq(researchIdeas.id, idea.id),
        isNull(researchIdeas.final),
        or(isNull(researchIdeas.finalHash), lt(researchIdeas.finalOpenedAt, new Date(openedAt.getTime() - STUCK_AFTER_MS))),
      ),
    )
    .returning();
  if (!claimed) throw new ProtocolError("the final test for this idea is already running or has been used");

  const trials = await trialCount(idea.id);
  const search = await searchBehind(idea.id, strategyHash);
  let record: FinalRecord;
  try {
    const { result, description } = await engine.finalTest({
      strategy,
      ...windowsOf(idea),
      trials,
      walk_forward: search && walkForwardOf(search),
    });
    record = {
      verdict: result.verdict,
      final: summarize({ description, result: result.final }),
      consistency: result.consistency,
      trials,
      earlier_final_tests: await earlierFinalTests(claimed),
    };
  } catch (e) {
    await db
      .update(researchIdeas)
      .set({ finalHash: null, finalOpenedAt: null })
      .where(and(eq(researchIdeas.id, idea.id), eq(researchIdeas.finalOpenedAt, openedAt), isNull(researchIdeas.final)));
    throw e;
  }
  const [done] = await db
    .update(researchIdeas)
    .set({ final: record })
    .where(and(eq(researchIdeas.id, idea.id), eq(researchIdeas.finalOpenedAt, openedAt), isNull(researchIdeas.final)))
    .returning();
  if (!done) throw new ProtocolError("another final test for this idea finished first");

  // Versions saved before the test ran learn how it went.
  const saved = await db.select().from(strategyResearch).where(eq(strategyResearch.ideaId, idea.id));
  for (const s of saved) {
    await db
      .update(strategyResearch)
      .set({ report: await reportOn(done, s.strategyHash) })
      .where(eq(strategyResearch.strategyId, s.strategyId));
  }
  return reportOn(done, strategyHash);
}

function walkForwardOf(s: SearchSummary): WalkForwardSummary {
  const o = s.out_of_sample;
  return {
    folds: o.folds,
    folds_beating_equal_weight: o.folds_beating_equal_weight,
    return_pct: o.metrics.total_return_pct,
    sharpe: o.metrics.sharpe,
    equal_weight_return_pct: o.equal_weight.metrics.total_return_pct,
    equal_weight_sharpe: o.equal_weight.metrics.sharpe,
  };
}
