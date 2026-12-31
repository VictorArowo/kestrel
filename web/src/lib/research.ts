// The shapes the research protocol stores and the UI shows. No server code here: client
// components import it.

import type { BacktestSummary, Consistency, SearchSummary, Verdict, Windows } from "./engine";

/** The result of a final test, kept for good. */
export type FinalRecord = {
  verdict: Verdict;
  /** The unseen window on its own. */
  final: BacktestSummary;
  consistency: Consistency;
  /** Trials spent on the idea when the window was opened. */
  trials: number;
  /** Final tests on much the same symbols and dates in other conversations, before this one. */
  earlier_final_tests: number;
};

/**
 * Where a strategy stands with the final test:
 * - tested: this exact strategy took it.
 * - used: another version in the same conversation took it, so this one never can.
 * - locked: nobody has looked yet.
 */
export type FinalStatus = "tested" | "used" | "locked";

/** Attached to every research result, so nothing is shown without its context. */
export type ResearchState = {
  windows: Windows;
  trials: number;
  final_status: FinalStatus;
  earlier_final_tests: number;
};

/** Everything behind a saved strategy's verdict. Its research backtest is stored beside it. */
export type ResearchReport = ResearchState & {
  record: FinalRecord | null;
  search: SearchSummary | null;
};

export const LEGACY_LABEL = "Tested before the locked final test existed";

/** A few words on where a strategy stands, for headings and tables. */
export function standing(r: Pick<ResearchReport, "final_status" | "record"> | null | undefined): string {
  if (!r) return LEGACY_LABEL;
  if (r.record && r.final_status === "tested") return r.record.verdict.label;
  return r.final_status === "used" ? "Final test already used" : "Final test not run";
}

/** Whether two universes are close enough to count as the same idea: most symbols in common. */
export function similarUniverse(a: string[], b: string[]): boolean {
  const [x, y] = [new Set(a), new Set(b)];
  const shared = [...x].filter((s) => y.has(s)).length;
  return shared / (x.size + y.size - shared) >= 0.6;
}

/** Whether two final-test windows cover mostly the same days. Dates are YYYY-MM-DD. */
export function sameWindow(a: { start: string; end: string }, b: { start: string; end: string }): boolean {
  const t = (d: string) => Date.parse(d) / 86_400_000;
  const overlap = Math.min(t(a.end), t(b.end)) - Math.max(t(a.start), t(b.start)) + 1;
  const shorter = Math.min(t(a.end) - t(a.start), t(b.end) - t(b.start)) + 1;
  return overlap / shorter >= 0.5;
}
