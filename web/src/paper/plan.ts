// Turns the engine's intents into orders for Alpaca. Pure: no database, no network.

import type { Book, EngineOrder } from "@/lib/engine";
import { isoDate } from "./dates";

/** An order of an earlier bar that hasn't finished. */
export type OpenOrder = { symbol: string; side: "buy" | "sell"; status: string; notional: number | null; fillQty: number | null; fillPrice: number | null };

export type PlannedOrder = {
  symbol: string;
  side: "buy" | "sell";
  qty?: number;
  notional?: number;
  /** Symbols whose sale in the same plan pays for this buy. */
  fundedBy: string[];
  intent: EngineOrder;
  reason: string;
  /** Set when we've decided not to send it. */
  skip?: string;
};

/** Below this an order isn't worth sending, and Alpaca refuses it. */
const MIN_DOLLARS = 1;

/**
 * Sells go first. Buys are capped by the cash the book will have once those sells fill, estimated
 * at the last close, less what earlier buys still have to spend. A symbol with an unfinished order
 * is left alone until it finishes, because we don't know what we'll hold; the others trade as
 * usual. Everything asked for and not sent comes back with `skip` saying why.
 */
export function plan(
  intents: EngineOrder[],
  book: Book,
  equity: number,
  prices: Record<string, number | null>,
  { open = [], maxPositions }: { open?: OpenOrder[]; maxPositions?: number } = {},
): PlannedOrder[] {
  const busy = new Set(open.map((o) => o.symbol));
  const seen = new Set<string>();
  const sells: PlannedOrder[] = [];
  const buys: PlannedOrder[] = [];
  const skipped: PlannedOrder[] = [];

  for (const o of intents) {
    const price = prices[o.symbol] ?? null;
    const held = book.positions[o.symbol]?.qty ?? 0;
    const base = { symbol: o.symbol, intent: o, reason: o.reason, fundedBy: [] };
    const skip = (why: string) => skipped.push({ ...base, side: o.type === "sell" ? "sell" : "buy", skip: why });

    if (seen.has(o.symbol)) skip("another rule already ordered this symbol on the same bar");
    else if (busy.has(o.symbol)) skip(`an earlier ${o.symbol} order hasn't finished`);
    else if (o.type === "sell") {
      if (held <= 0) skip("there is nothing to sell");
      else sells.push({ ...base, side: "sell", qty: o.fraction >= 0.9999 ? held : held * o.fraction });
    } else if (o.type === "buy") {
      if (held > 0) skip("it is already held");
      else buys.push({ ...base, side: "buy", notional: o.dollars });
    } else if (!price) skip("there is no price to size it with");
    else {
      const diff = o.weight * equity - held * price;
      // Close enough to the target already. The backtest leaves these alone too.
      if (Math.abs(diff) < Math.max(MIN_DOLLARS, equity * 0.005)) continue;
      if (diff > 0) buys.push({ ...base, side: "buy", notional: diff });
      else sells.push({ ...base, side: "sell", qty: o.weight <= 0 ? held : Math.min(held, -diff / price) });
    }
    seen.add(o.symbol);
  }

  const committed = open
    .filter((o) => o.side === "buy")
    .reduce((sum, o) => sum + Math.max(0, (o.notional ?? 0) - (o.fillQty ?? 0) * (o.fillPrice ?? 0)), 0);
  // Spend cash in hand before sale proceeds, so as few buys as possible depend on a sale.
  const purse = [
    { from: null as string | null, dollars: Math.max(0, book.cash - committed) },
    ...sells.map((s) => ({ from: s.symbol, dollars: s.qty! * (prices[s.symbol] ?? 0) })),
  ];
  // An unfinished buy of something new will be a position by the time these fill.
  const opening = new Set(open.filter((o) => o.side === "buy" && !book.positions[o.symbol]).map((o) => o.symbol));
  const closing = sells.filter((s) => s.qty === book.positions[s.symbol]?.qty).length;
  let positions = Object.keys(book.positions).length + opening.size - closing;

  const funded: PlannedOrder[] = [];
  for (const b of buys) {
    const isNew = !book.positions[b.symbol];
    if (isNew && opening.size > 0 && maxPositions != null && positions >= maxPositions) {
      skipped.push({ ...b, notional: undefined, skip: `an unfinished order already takes the last of ${maxPositions} positions` });
      continue;
    }
    const available = purse.reduce((sum, p) => sum + p.dollars, 0);
    // Leave a little room for the open to gap up from the last close.
    const notional = Math.floor(Math.min(b.notional!, available * 0.995) * 100) / 100;
    if (!(notional >= MIN_DOLLARS)) {
      skipped.push({ ...b, skip: "there is no cash left for it" });
      continue;
    }
    let owed = notional;
    const fundedBy: string[] = [];
    for (const p of purse) {
      const take = Math.min(owed, p.dollars);
      if (take <= 0) continue;
      p.dollars -= take;
      owed -= take;
      if (p.from) fundedBy.push(p.from);
    }
    if (isNew) positions++;
    funded.push({ ...b, notional, fundedBy });
  }
  return [...sells, ...funded, ...skipped];
}

/** One portfolio places at most one order per symbol, side and bar, so this names it for good. */
export function clientOrderId(portfolioId: string, t: number, side: string, symbol: string): string {
  return `${portfolioId}-${isoDate(t)}-${side}-${symbol.replace("/", "")}`;
}
