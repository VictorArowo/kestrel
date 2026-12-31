// Compares every portfolio's book with the Alpaca account they share. Differences are stored and
// explained. Only one kind is repaired: a crypto buy fee we know Alpaca takes in coin, and then
// only when it accounts for the whole difference. Nothing here ever sends an order.

import { and, count, desc, eq, gt, inArray, isNotNull, like, sql } from "drizzle-orm";
import { db, ledger, orders, portfolios, reconciliations, type ReconcileItem, type ReconcileStatus } from "@/db";
import { alpaca, units } from "./alpaca";
import { isCrypto } from "./dates";
import { type Entry, type LedgerRow, history, post, rebuild, sameBook } from "./ledger";
import { coinFee, UNFINISHED } from "./orders";
import { type Lease, LeaseLost, transact } from "./store";

export type Reconciliation = typeof reconciliations.$inferSelect;

const SEVERITY: ReconcileStatus[] = ["ok", "pending", "repaired", "explained", "mismatch"];
export const worst = (items: { status: ReconcileStatus }[]): ReconcileStatus =>
  items.reduce<ReconcileStatus>((w, i) => (SEVERITY.indexOf(i.status) > SEVERITY.indexOf(w) ? i.status : w), "ok");

/** Alpaca writes crypto positions without the slash its orders use. */
const key = (symbol: string) => symbol.replace("/", "");

export const latestReconciliation = () => db.query.reconciliations.findFirst({ orderBy: desc(reconciliations.id) });

/**
 * Once a day, hourly while something is wrong, and as soon as a crypto fill is booked: its fee is
 * rounded per execution, so our figure can be out by a billionth, which is enough for Alpaca to
 * refuse the sale of the whole position.
 */
export async function reconcileIsDue(): Promise<boolean> {
  const last = await latestReconciliation();
  if (!last) return (await db.select({ id: portfolios.id }).from(portfolios).limit(1)).length > 0;
  const hours = (Date.now() - last.createdAt.getTime()) / 3_600_000;
  if (last.status === "error" || hours >= (last.status === "mismatch" ? 1 : 24)) return true;
  const fills = await db
    .select({ id: ledger.id })
    .from(ledger)
    .where(and(eq(ledger.kind, "fill"), like(ledger.symbol, "%/%"), gt(ledger.createdAt, last.createdAt)))
    .limit(1);
  return fills.length > 0;
}

/**
 * `acceptCash` takes the account's cash as it is now for the new starting point, after a deposit
 * or some other difference has been looked into. Run it holding the lease.
 */
export async function reconcile(lease: Lease, { acceptCash = false } = {}): Promise<Reconciliation> {
  const createdAt = new Date();
  try {
    await lease.renew();
    const [account, positions] = [await alpaca.account(), await alpaca.positions()];
    await lease.renew();
    const all = await db.select().from(portfolios);
    const open = await db.select().from(orders).where(inArray(orders.status, [...UNFINISHED]));
    const items: ReconcileItem[] = [];

    for (const p of all) {
      const rebuilt = rebuild(p.initialCash, await history(db, p.id));
      if (!sameBook(rebuilt, p.book)) {
        items.push({
          kind: "book",
          name: p.name,
          portfolioIds: [p.id],
          book: p.book.cash,
          alpaca: rebuilt.cash,
          status: "mismatch",
          note: "The stored book isn't the sum of its ledger. The ledger is the record to trust.",
        });
      }
    }

    const remote = new Map(positions.map((p) => [key(p.symbol), Number(p.qty)]));
    const names = new Map<string, string>(positions.map((p) => [key(p.symbol), p.symbol]));
    for (const s of [...all.flatMap((p) => Object.keys(p.book.positions)), ...open.map((o) => o.symbol)]) names.set(key(s), s);
    for (const [k, symbol] of [...names].sort()) {
      const holders = all.filter((p) => p.book.positions[symbol]);
      const held = holders.reduce((sum, p) => sum + p.book.positions[symbol].qty, 0);
      const inFlight = open.filter((o) => o.symbol === symbol);
      items.push(await comparePosition(symbol, holders.map((p) => p.id), held, remote.get(k) ?? 0, inFlight));
    }

    const cash = await compareCash(Number(account.cash), all, open.length > 0, acceptCash);
    if (cash.item) items.push(cash.item);
    return await store({ status: worst(items), items, cashBaseline: cash.baseline, createdAt });
  } catch (e) {
    if (e instanceof LeaseLost) throw e;
    return await store({ status: "error", error: (e as Error).message, createdAt });
  }
}

async function store(row: typeof reconciliations.$inferInsert): Promise<Reconciliation> {
  const [saved] = await db.insert(reconciliations).values(row).returning();
  return saved;
}

async function comparePosition(
  symbol: string,
  portfolioIds: string[],
  book: number,
  held: number,
  inFlight: { side: string }[],
): Promise<ReconcileItem> {
  const item = { kind: "position" as const, name: symbol, portfolioIds, book, alpaca: held };
  const diff = held - book;
  // Half of the last decimal Alpaca keeps.
  if (Math.abs(diff) < 6e-10) return { ...item, status: "ok" };
  if (inFlight.some((o) => (diff > 0 ? o.side === "buy" : o.side === "sell"))) {
    return { ...item, status: "pending", note: "An unfinished order explains the direction of the difference." };
  }
  if (!portfolioIds.length) {
    return isCrypto(symbol) && held > 0 && held <= 1e-7
      ? { ...item, status: "explained", note: "A rounding remainder from a closed position." }
      : { ...item, status: "mismatch", note: "Alpaca holds this and no portfolio does. It has been left alone." };
  }
  if (isCrypto(symbol)) {
    const fee = await repairFee(symbol, portfolioIds, book, held);
    if (fee) return { ...item, ...fee };
  }
  const ratio = held > book ? held / book : book / held;
  const looksSplit = !isCrypto(symbol) && held > 0 && ratio > 1.4 && Math.abs(ratio * 2 - Math.round(ratio * 2)) < 0.01;
  const what = diff > 0 ? "more" : "fewer";
  return {
    ...item,
    status: "mismatch",
    note: looksSplit
      ? `Alpaca holds ${what} by a factor of ${Number(ratio.toFixed(2))}, which looks like a split that isn't in the ledger.`
      : `Alpaca holds ${units(Math.abs(diff))} ${what} than the books. A fill was missed, or someone traded in the account directly.`,
  };
}

/** Explains a crypto difference by Alpaca's buy fee, booking the fee where the ledger lacks it. */
async function repairFee(symbol: string, portfolioIds: string[], book: number, held: number): Promise<(Pick<ReconcileItem, "status" | "note"> & { book?: number }) | null> {
  const short = book - held;
  return transact(async (tx) => {
    const holders = await tx.select().from(portfolios).where(inArray(portfolios.id, portfolioIds));
    const now = holders.reduce((sum, p) => sum + (p.book.positions[symbol]?.qty ?? 0), 0);
    if (Math.abs(now - book) > 1e-12) throw new Error(`the ${symbol} books changed while being compared`);

    const rows: LedgerRow[] = [];
    for (const p of holders) {
      const mine = (await history(tx, p.id)).filter((r) => r.symbol === symbol);
      // Only the lots behind the current position: a closed one settled its fees when it was sold.
      rows.push(...mine.filter((r) => r.t >= p.book.positions[symbol].entry_t));
    }
    const buys = rows.filter((r) => r.kind === "fill" && r.qty > 0);
    if (!buys.length) return null;
    const charged = new Set(rows.filter((r) => r.kind !== "fill" && r.qty < 0).map((r) => r.orderId));
    const unbooked = buys.filter((r) => !charged.has(r.orderId));
    const missing = unbooked.reduce((sum, r) => sum + coinFee(r.qty), 0);
    const fees = buys.reduce((sum, r) => sum + coinFee(r.qty), 0);
    // Alpaca rounds up the fee of each execution, and we only see their sum.
    const rounding = Math.max(5e-9, fees * 0.02);

    if (short < 0) {
      return -short <= fees - missing + rounding
        ? { status: "explained", note: "Alpaca hasn't taken its buy fee out of the position yet; the book has." }
        : null;
    }
    if (Math.abs(short - missing) > rounding) return null;

    let left = short;
    const adjust = (r: { portfolioId: string; price: number; t: number; orderId: string | null }, qty: number, ref: string, note: string) => {
      left -= qty;
      const entry: Omit<Entry, "portfolioId" | "realized"> = {
        ref: `adjustment:${ref}`,
        kind: "adjustment",
        symbol,
        qty: -qty,
        price: r.price,
        fee: qty * r.price,
        orderId: r.orderId,
        t: r.t,
        note,
      };
      return post(tx, r.portfolioId, [entry]);
    };
    for (const [i, r] of unbooked.entries()) {
      const qty = i === unbooked.length - 1 ? left : coinFee(r.qty);
      const note = `Alpaca kept ${units(qty)} of the ${units(r.qty)} bought as its 0.25% fee, which wasn't booked at the time.`;
      await adjust({ ...r, price: r.price! }, qty, `crypto-fee:${r.id}`, note);
    }
    if (!unbooked.length) {
      const p = holders.reduce((a, b) => (b.book.positions[symbol].qty > a.book.positions[symbol].qty ? b : a));
      const last = buys.filter((r) => r.portfolioId === p.id).at(-1)!;
      await adjust({ ...last, price: last.price! }, left, `fee-rounding:${last.id}:${Date.now()}`, "Alpaca rounds its fee up on each execution.");
    }
    const what = unbooked.length ? "Alpaca's 0.25% buy fee, taken in coin, was missing from the book" : "Alpaca rounded its buy fee up";
    return { status: "repaired", book: held, note: `${what}. Booked ${units(short)} as an adjustment; the book said ${units(book)}.` };
  });
}

/**
 * The account holds more cash than the portfolios were given, so compare changes: whatever isn't
 * explained by the portfolios' own trading should stay the same from one check to the next.
 */
async function compareCash(
  cash: number,
  all: (typeof portfolios.$inferSelect)[],
  busy: boolean,
  accept: boolean,
): Promise<{ baseline: number | null; item: ReconcileItem | null }> {
  const traded = all.reduce((sum, p) => sum + p.book.cash - p.initialCash, 0);
  const [since] = await db.select().from(reconciliations).where(isNotNull(reconciliations.cashBaseline)).orderBy(desc(reconciliations.id)).limit(1);
  const known = accept ? null : (since?.cashBaseline ?? null);
  // Mid-fill cash would be the wrong starting point.
  if (known === null) return { baseline: busy ? null : cash - traded, item: null };

  const diff = cash - (known + traded);
  const item = { kind: "cash" as const, name: "cash", portfolioIds: all.map((p) => p.id), book: known + traded, alpaca: cash };
  const [{ fills }] = await db.select({ fills: count() }).from(ledger).where(eq(ledger.kind, "fill"));
  // Alpaca rounds each execution to the cent.
  const tolerance = 0.05 + 0.01 * fills;
  const done = (status: ReconcileStatus, note?: string) => ({ baseline: known, item: { ...item, status, note } });
  if (Math.abs(diff) <= tolerance) return done("ok");
  if (busy) return done("pending", "An unfinished order may explain it.");
  const [{ dividends }] = await db
    .select({ dividends: sql<number>`coalesce(sum(${ledger.cash}), 0)` })
    .from(ledger)
    .where(eq(ledger.kind, "dividend"));
  if (diff < 0 && dividends > 0 && -diff <= dividends + tolerance) {
    return done("explained", `The books include $${dividends.toFixed(2)} of dividends; Alpaca's paper account hasn't paid all of them.`);
  }
  return done(
    "mismatch",
    `Alpaca has $${Math.abs(diff).toFixed(2)} ${diff > 0 ? "more" : "less"} than the books. A fill was missed, a fee isn't booked, or money moved in the account directly.`,
  );
}
