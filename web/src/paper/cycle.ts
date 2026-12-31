// One paper trading cycle. In order: finish orders an earlier cycle left in doubt, book fills,
// apply splits and dividends, compare with Alpaca when that's due, then ask the engine what each
// strategy wants after the latest close and send it. Safe to run as often as you like: each
// portfolio decides once per bar, and a lease stops cycles overlapping. Safe to kill at any point:
// see orders.ts.

import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import { db, equitySnapshots, orders, paperRuns, portfolios } from "@/db";
import { type DecideResponse, engine } from "@/lib/engine";
import { applyCorporateActions } from "./actions";
import { DAY } from "./dates";
import { resume, sendPlan, settle, UNFINISHED } from "./orders";
import { clientOrderId, plan } from "./plan";
import { type Reconciliation, reconcile, reconcileIsDue } from "./reconcile";
import { acquire, type Lease, LeaseLost, transact } from "./store";

export type CycleReport = {
  /** Why the cycle didn't run. */
  skipped?: string;
  settled: number;
  decided: { portfolio: string; date: string; orders: number }[];
  /** Splits and dividends booked. */
  actions: string[];
  /** Things worth knowing that didn't stop anything. */
  notes: string[];
  errors: string[];
  reconciled?: string;
};

const empty = (): CycleReport => ({ settled: 0, decided: [], actions: [], notes: [], errors: [] });

/** How long after a bar completes to wait for symbols whose bar hasn't arrived. */
const STALE_WAIT_HOURS = 2;

export async function runCycle(): Promise<CycleReport> {
  const lease = await acquire();
  if (!lease) return { ...empty(), skipped: "another cycle is running" };
  const report = empty();
  const [run] = await db.insert(paperRuns).values({ startedAt: new Date() }).returning({ id: paperRuns.id });
  try {
    const ctx = { lease, errors: report.errors };
    await resume(ctx);
    report.settled = await settle(ctx);
    const unchecked = await applyCorporateActions(report);
    if (await reconcileIsDue()) report.reconciled = (await reconcile(lease)).status;
    await decideAll(lease, report, unchecked);
  } catch (e) {
    if (e instanceof LeaseLost) report.notes.push("another cycle took over, so this one stopped");
    else report.errors.push((e as Error).message);
  } finally {
    await db.update(paperRuns).set({ finishedAt: new Date(), report }).where(eq(paperRuns.id, run.id));
    await db.delete(paperRuns).where(lt(paperRuns.startedAt, new Date(Date.now() - 30 * DAY * 1000)));
    await lease.release();
  }
  return report;
}

/** Compares with Alpaca now, booking fills first so they don't show up as differences. */
export async function reconcileNow(options?: { acceptCash?: boolean }): Promise<Reconciliation | null> {
  const lease = await acquire();
  if (!lease) return null;
  try {
    await settle({ lease, errors: [] });
    return await reconcile(lease, options);
  } finally {
    await lease.release();
  }
}

async function decideAll(lease: Lease, report: CycleReport, unchecked: Set<string>) {
  const active = await db.select().from(portfolios).where(eq(portfolios.status, "active"));
  for (const p of active) {
    if (unchecked.has(p.id)) {
      report.notes.push(`${p.name} hasn't decided: its stocks couldn't be checked for splits`);
      continue;
    }
    try {
      await lease.renew();
      const d = await engine.decide(p.spec, p.book, { lastDecidedT: p.lastDecidedT });
      const stale = d.stale ?? [];
      if (stale.length) report.notes.push(`${p.name}: the latest bar is missing for ${stale.join(", ")}`);
      if (p.lastDecidedT != null && d.t <= p.lastDecidedT) continue;
      // Orders for the next open can wait a little for a late bar. After that the rest go ahead.
      if (stale.length && Date.now() / 1000 < d.t + DAY + STALE_WAIT_HOURS * 3600) continue;
      await lease.renew();
      const planned = await savePlan(p, d);
      if (planned === null) continue;
      report.decided.push({ portfolio: p.name, date: d.date, orders: planned });
      if (planned) await sendPlan({ lease, errors: report.errors }, p.id, d.t);
    } catch (e) {
      if (e instanceof LeaseLost) throw e;
      report.errors.push(`${p.name}: ${(e as Error).message}`);
    }
  }
}

/**
 * Saves everything a bar's decision produced in one transaction, before any of it is sent: the
 * orders, that the bar is decided, and the equity it was decided on. So a bar is never decided
 * twice, no order is forgotten, and equity is recorded once, before the decision's own fills can
 * change it. Returns the number of orders to send, or null if the bar was already decided.
 */
async function savePlan(p: typeof portfolios.$inferSelect, d: DecideResponse): Promise<number | null> {
  return transact(async (tx) => {
    const seen = p.lastDecidedT == null ? isNull(portfolios.lastDecidedT) : eq(portfolios.lastDecidedT, p.lastDecidedT);
    const mine = await tx
      .update(portfolios)
      .set({ lastDecidedT: d.t, marks: { t: d.t, prices: d.prices, engineVersion: d.engine_version } })
      .where(and(eq(portfolios.id, p.id), eq(portfolios.status, "active"), seen))
      .returning({ id: portfolios.id });
    if (!mine.length) return null;
    await tx.insert(equitySnapshots).values({ portfolioId: p.id, t: d.t, equity: d.equity }).onConflictDoNothing();

    const open = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.portfolioId, p.id), inArray(orders.status, [...UNFINISHED])));
    const planned = plan(d.orders, p.book, d.equity, d.prices, { open, maxPositions: p.spec.risk?.max_positions });
    if (!planned.length) return 0;
    const sells = new Map(planned.filter((o) => o.side === "sell" && !o.skip).map((o) => [o.symbol, crypto.randomUUID()]));
    await tx.insert(orders).values(
      planned.map((o) => ({
        id: o.side === "sell" && !o.skip ? sells.get(o.symbol)! : crypto.randomUUID(),
        portfolioId: p.id,
        symbol: o.symbol,
        side: o.side,
        intent: o.intent,
        reason: o.reason,
        decidedT: d.t,
        status: o.skip ? ("skipped" as const) : ("planned" as const),
        clientOrderId: o.skip ? null : clientOrderId(p.id, d.t, o.side, o.symbol),
        fundedBy: o.fundedBy.length ? o.fundedBy.map((s) => sells.get(s)!) : null,
        qty: o.qty ?? null,
        notional: o.notional ?? null,
        error: o.skip ?? null,
      })),
    );
    return planned.filter((o) => !o.skip).length;
  });
}
