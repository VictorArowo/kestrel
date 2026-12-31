// Splits and dividends. The engine's bars are split-adjusted, so a position held through a split
// has to be adjusted too, or a stop fires on a loss that never happened.
//
// Assumptions: dates are ex-dates and amounts per share are as declared that day. Alpaca adjusts
// share counts itself on the ex-date, but its paper accounts may pay dividends late or not at all.
// We book what the position is owed and leave any gap for reconciliation to show.

import { and, eq, lt, sql } from "drizzle-orm";
import { db, ledger, portfolios } from "@/db";
import { type CorporateAction, EngineError, engine } from "@/lib/engine";
import { DAY, dayStart, isCrypto, isoDate, newYorkDate } from "./dates";
import { type Entry, post } from "./ledger";
import { transact } from "./store";

/** Shares sold this recently may still be owed something we hadn't heard about when they were sold. */
const LOOK_BACK_DAYS = 10;

/** One event per symbol, kind and date, so two payments on one day are booked as their sum. */
function combine(actions: CorporateAction[], today: string): CorporateAction[] {
  const byKey = new Map<string, CorporateAction>();
  for (const a of actions) {
    if (a.date > today) continue;
    const key = `${a.date}:${a.kind}:${a.symbol}`;
    const prev = byKey.get(key);
    byKey.set(key, prev && a.kind === "dividend" ? { ...prev, cash_per_share: (prev.cash_per_share ?? 0) + (a.cash_per_share ?? 0) } : a);
  }
  return [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date) || b.kind.localeCompare(a.kind));
}

/**
 * Books every split and dividend not booked yet, for all portfolios. Returns the portfolios whose
 * stocks couldn't be checked: they shouldn't decide on a book that might be missing a split.
 */
export async function applyCorporateActions(report: { errors: string[]; actions: string[] }): Promise<Set<string>> {
  const today = newYorkDate(new Date());
  const recent = dayStart(today) - LOOK_BACK_DAYS * DAY;
  const all = await db.select().from(portfolios);
  const sold = await db
    .selectDistinct({ portfolioId: ledger.portfolioId, symbol: ledger.symbol })
    .from(ledger)
    .where(sql`${ledger.t} >= ${recent} and ${ledger.symbol} is not null`);
  const exposed = all
    .map((p) => {
      const symbols = new Set([...Object.keys(p.book.positions), ...sold.filter((s) => s.portfolioId === p.id).map((s) => s.symbol!)]);
      return { p, symbols: [...symbols].filter((s) => !isCrypto(s)) };
    })
    .filter((x) => x.symbols.length);
  if (!exposed.length) return new Set();

  const symbols = [...new Set(exposed.flatMap((x) => x.symbols))].sort();
  const start = Math.min(recent, ...exposed.flatMap((x) => x.symbols.map((s) => x.p.book.positions[s]?.entry_t ?? recent)));
  let actions: CorporateAction[];
  try {
    actions = combine(await engine.actions(symbols, isoDate(start), today), today);
  } catch (e) {
    // An engine without the endpoint would stop stock portfolios for good, so carry on and say so.
    const missing = e instanceof EngineError && e.status === 404;
    report.errors.push(`splits and dividends weren't checked: ${(e as Error).message}${missing ? " (this engine can't look them up)" : ""}`);
    return missing ? new Set() : new Set(exposed.map((x) => x.p.id));
  }

  const blocked = new Set<string>();
  for (const { p, symbols } of exposed) {
    for (const a of actions.filter((x) => symbols.includes(x.symbol))) {
      try {
        if (await applyOne(p.id, a)) report.actions.push(`${p.name}: ${a.symbol} ${a.kind} on ${a.date}`);
      } catch (e) {
        report.errors.push(`${p.name}: ${a.symbol} ${a.kind} on ${a.date}: ${(e as Error).message}`);
        blocked.add(p.id);
      }
    }
  }
  return blocked;
}

async function applyOne(portfolioId: string, a: CorporateAction): Promise<boolean> {
  const t = dayStart(a.date);
  const ref = `${a.kind}:${portfolioId}:${a.symbol}:${a.date}`;
  return transact(async (tx) => {
    if ((await tx.select({ id: ledger.id }).from(ledger).where(eq(ledger.ref, ref))).length) return false;
    // Shares held going into the ex-date, however late we hear about it. Shares bought on the day
    // are already in new units and aren't owed the dividend.
    const [{ qty }] = await tx
      .select({ qty: sql<number>`coalesce(sum(${ledger.qty}), 0)` })
      .from(ledger)
      .where(and(eq(ledger.portfolioId, portfolioId), eq(ledger.symbol, a.symbol), lt(ledger.t, t)));
    if (qty <= 1e-9) return false;
    const base = { ref, kind: a.kind, symbol: a.symbol, t } satisfies Partial<Entry>;
    if (a.kind === "split") {
      const ratio = a.ratio ?? 0;
      if (!(ratio > 0)) throw new Error(`a split needs a ratio, not ${a.ratio}`);
      const [last] = await tx
        .select({ price: ledger.price })
        .from(ledger)
        .where(and(eq(ledger.portfolioId, portfolioId), eq(ledger.symbol, a.symbol), eq(ledger.kind, "fill"), lt(ledger.t, t)))
        .orderBy(sql`${ledger.id} desc`)
        .limit(1);
      await post(tx, portfolioId, [
        { ...base, qty: qty * (ratio - 1), price: last ? last.price! / ratio : null, note: `${ratio} new shares for each old one.` },
      ]);
    } else {
      const cash = qty * (a.cash_per_share ?? 0);
      if (!(cash > 0)) throw new Error(`a dividend needs an amount, not ${a.cash_per_share}`);
      await post(tx, portfolioId, [{ ...base, cash, price: a.cash_per_share, note: `${a.cash_per_share} a share on ${Number(qty.toFixed(6))} shares.` }]);
    }
    return true;
  });
}
