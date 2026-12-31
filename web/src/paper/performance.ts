// How a paper portfolio is doing, and how that compares with what its backtest led us to expect.

import type { Expectation, Marks } from "@/db";
import type { Book, Point } from "@/lib/engine";
import { DAY } from "./dates";
import type { LedgerRow } from "./ledger";

export type Valued = {
  symbol: string;
  qty: number;
  entryPrice: number;
  entryT: number;
  price: number | null;
  value: number;
  /** After the fees paid to open it. */
  pnl: number;
};

/** Positions at the closes last decided on, or at cost where there's no close yet. */
export function value(book: Book, marks: Marks | null): { positions: Valued[]; total: number } {
  const positions = Object.entries(book.positions).map(([symbol, p]) => {
    const price = marks?.prices[symbol] ?? null;
    const at = price ?? p.entry_price;
    return { symbol, qty: p.qty, entryPrice: p.entry_price, entryT: p.entry_t, price, value: p.qty * at, pnl: p.qty * (at - p.entry_price) - p.entry_fees };
  });
  return { positions, total: book.cash + positions.reduce((s, p) => s + p.value, 0) };
}

/** Where the money went. Together with the open positions' profit it adds up to the change in value. */
export function tally(rows: LedgerRow[]) {
  const sum = (kind: LedgerRow["kind"] | null, f: (r: LedgerRow) => number) => rows.filter((r) => !kind || r.kind === kind).reduce((s, r) => s + f(r), 0);
  return { realized: sum(null, (r) => r.realized), dividends: sum("dividend", (r) => r.cash), fees: sum(null, (r) => r.fee) };
}

export function maxDrawdown(points: Point[]): number {
  let peak = -Infinity;
  let worst = 0;
  for (const { v } of points) {
    peak = Math.max(peak, v);
    worst = Math.min(worst, (v / peak - 1) * 100);
  }
  return worst;
}

/** What the backtest's yearly rate comes to over `days`. A yardstick, not a forecast. */
export const pace = (e: Expectation, days: number) => ((1 + e.metrics.cagr_pct / 100) ** (days / 365) - 1) * 100;

/** The benchmark on each date of `equity`, carrying the last close over days it doesn't trade. */
export function align(equity: Point[], bars: { t: number; c: number }[]): Point[] | null {
  let i = -1;
  const out: Point[] = [];
  for (const { t } of equity) {
    while (i + 1 < bars.length && bars[i + 1].t <= t) i++;
    if (i < 0 || t - bars[i].t > 7 * DAY) return null;
    out.push({ t, v: bars[i].c });
  }
  return out;
}
