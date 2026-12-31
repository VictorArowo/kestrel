// The ledger is the source of truth for a paper portfolio. `apply` is the only code that changes a
// book, and it runs both when an entry is booked and when the book is rebuilt from scratch, so the
// two can't disagree.

import { asc, eq } from "drizzle-orm";
import { ledger, portfolios } from "@/db";
import type { Book } from "@/lib/engine";
import type { Tx } from "./store";

export type Entry = typeof ledger.$inferInsert;
export type LedgerRow = typeof ledger.$inferSelect;

/** Alpaca counts units to nine decimals; no more than one of those isn't a position. */
const DUST = 1e-9;

export type Effect = Pick<Entry, "kind" | "symbol" | "t"> & Partial<Pick<Entry, "qty" | "cash" | "price" | "fee">>;

/**
 * The book after one entry, and the profit it locked in. Position fields follow the backtester:
 * `entry_price` is the average fill price before fees (stops compare with it), `entry_t` is the
 * date the position was opened, and `entry_fees` waits there until a sale realises it.
 */
export function apply(book: Book, e: Effect): { book: Book; realized: number } {
  const qty = e.qty ?? 0;
  const fee = e.fee ?? 0;
  const cash = book.cash + (e.cash ?? 0);
  const positions = { ...book.positions };
  if (!e.symbol || (qty === 0 && fee === 0)) return { book: { cash, positions }, realized: 0 };
  const pos = positions[e.symbol];
  let realized = 0;

  if (e.kind === "fill" && qty < 0) {
    if (!pos) throw new Error(`the book holds no ${e.symbol} to sell`);
    const share = Math.min(1, -qty / pos.qty);
    const entryFees = pos.entry_fees * share;
    realized = (e.cash ?? 0) + qty * pos.entry_price - entryFees;
    const left = pos.qty + qty;
    if (left <= DUST) delete positions[e.symbol];
    else positions[e.symbol] = { ...pos, qty: left, entry_fees: pos.entry_fees - entryFees };
  } else if (qty === 0) {
    // A fee taken from sale proceeds.
    realized = -fee;
  } else if (e.kind === "fee" || e.kind === "adjustment") {
    // Fewer units for the same money: the purchase price stands and the difference is a cost.
    const left = (pos?.qty ?? 0) + qty;
    if (pos && left > DUST) positions[e.symbol] = { ...pos, qty: left, entry_fees: pos.entry_fees + fee };
    else {
      delete positions[e.symbol];
      realized = -fee - (pos?.entry_fees ?? 0);
    }
  } else {
    // A buy, or the shares a split adds, which arrive at no cost.
    const held = pos?.qty ?? 0;
    const cost = e.kind === "fill" ? qty * (e.price ?? 0) : 0;
    const total = held + qty;
    positions[e.symbol] = {
      qty: total,
      entry_price: pos ? (held * pos.entry_price + cost) / total : (e.price ?? 0),
      entry_t: pos?.entry_t ?? e.t,
      entry_fees: (pos?.entry_fees ?? 0) + fee,
    };
  }
  return { book: { cash, positions }, realized };
}

export function rebuild(initialCash: number, entries: Effect[]): Book {
  return entries.reduce<Book>((book, e) => apply(book, e).book, { cash: initialCash, positions: {} });
}

/** Appends entries and updates the stored book with them. A `ref` already booked aborts it all. */
export async function post(tx: Tx, portfolioId: string, entries: Omit<Entry, "portfolioId" | "realized">[]): Promise<Book> {
  const p = await tx.query.portfolios.findFirst({ where: eq(portfolios.id, portfolioId), columns: { book: true } });
  if (!p) throw new Error(`no portfolio ${portfolioId}`);
  let book = p.book;
  for (const e of entries) {
    const next = apply(book, e);
    await tx.insert(ledger).values({ ...e, portfolioId, realized: next.realized });
    book = next.book;
  }
  await tx.update(portfolios).set({ book }).where(eq(portfolios.id, portfolioId));
  return book;
}

export function history(tx: Pick<Tx, "select">, portfolioId: string): Promise<LedgerRow[]> {
  return tx.select().from(ledger).where(eq(ledger.portfolioId, portfolioId)).orderBy(asc(ledger.id));
}

export function sameBook(a: Book, b: Book): boolean {
  const near = (x: number, y: number) => Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
  const symbols = Object.keys(a.positions);
  return (
    near(a.cash, b.cash) &&
    symbols.length === Object.keys(b.positions).length &&
    symbols.every((s) => {
      const [p, q] = [a.positions[s], b.positions[s]];
      return !!q && near(p.qty, q.qty) && near(p.entry_price, q.entry_price) && near(p.entry_fees, q.entry_fees) && p.entry_t === q.entry_t;
    })
  );
}
