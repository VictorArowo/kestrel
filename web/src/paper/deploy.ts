import { db, type Expectation, portfolios, type strategies } from "@/db";
import type { BacktestSummary } from "@/lib/engine";

/** The headline numbers to hold paper trading against. */
export function expectation(b: BacktestSummary): Expectation {
  return {
    start: b.start,
    end: b.end,
    metrics: b.metrics,
    benchmark: b.benchmark && { symbol: b.benchmark.symbol, metrics: b.benchmark.metrics },
  };
}

/** Starts a paper portfolio on a copy of the strategy as it is now. */
export async function deploy(s: typeof strategies.$inferSelect, initialCash: number): Promise<string> {
  // Strategies saved before backtests recorded their origin have no hash or version.
  const made: Partial<BacktestSummary> & BacktestSummary = s.backtest;
  const [row] = await db
    .insert(portfolios)
    .values({
      strategyId: s.id,
      name: s.name,
      initialCash,
      spec: s.spec,
      specHash: made.strategy_hash ?? null,
      engineVersion: made.engine_version ?? null,
      expectation: made.metrics ? expectation(made) : null,
      book: { cash: initialCash, positions: {} },
    })
    .returning({ id: portfolios.id });
  return row.id;
}
