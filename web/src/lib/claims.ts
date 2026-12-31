// Results of `kestrel claims`: famous strategies tested on the years after they were published.
// claims/README.md has the method, which was committed before the tests were run.

import data from "@/data/claims.json";

export type Outcome = "held_up" | "cant_tell" | "fell_short";
type Summary = { total_return_pct: number; cagr_pct: number; sharpe: number; max_drawdown_pct: number };

export type ClaimResult = {
  claim: { id: string; name: string; claim: string; source: string; published: string; start: string; benchmark: string; differences: string[] };
  rules: string[];
  result: {
    outcome: Outcome;
    strategy: Summary;
    benchmark: Summary;
    /** Yearly return beyond what its exposure to the benchmark explains. */
    alpha_pct: number;
    alpha_ci95: [number, number];
    p_value: number;
    fills: number;
    cash_pct: number;
  };
};

export const claims = (data.results as unknown as ClaimResult[]).toSorted((a, b) => b.result.alpha_pct - a.result.alpha_pct);
export const testedTo = data.end;

export const OUTCOME: Record<Outcome, string> = { held_up: "held up", cant_tell: "can't tell", fell_short: "fell short" };

const count = (f: (r: ClaimResult["result"]) => boolean) => claims.filter((c) => f(c.result)).length;

/** The headline counts, worked out from the results so the words can't drift from them. */
export const tally = {
  total: claims.length,
  heldUp: count((r) => r.outcome === "held_up"),
  fellShort: count((r) => r.outcome === "fell_short"),
  earnedLess: count((r) => r.strategy.cagr_pct < r.benchmark.cagr_pct - 0.05),
  worseRatio: count((r) => r.strategy.sharpe < r.benchmark.sharpe),
  smallerFall: count((r) => r.strategy.max_drawdown_pct > r.benchmark.max_drawdown_pct + 10),
};
