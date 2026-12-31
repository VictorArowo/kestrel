// The life of an order, from a saved plan to fills in the ledger.
//
//   planned -> submitting -> submitted -> filled | partial | canceled | rejected | expired
//                  |  ^          ^
//                  v  |          |   (found at Alpaca by client order id)
//                 unknown -------+
//
// The whole plan is saved before anything is sent, and an order is marked `submitting` before the
// request goes out. So after a crash at any point the database says which orders might exist at
// Alpaca, and asking for them by client order id settles it. Sending one again is safe as well:
// Alpaca refuses a client order id it has already seen.

import { and, eq, inArray } from "drizzle-orm";
import { db, orders, portfolios, type OrderStatus } from "@/db";
import { AlpacaError, type AlpacaOrder, alpaca } from "./alpaca";
import { DAY, isCrypto, isoDate, newYorkTime, tradingDate } from "./dates";
import { type Entry, post } from "./ledger";
import { type Lease, LeaseLost, transact } from "./store";

export type Order = typeof orders.$inferSelect;

/** Not finished: no new order for the symbol until it is. */
export const UNFINISHED = ["planned", "submitting", "unknown", "submitted"] as const satisfies readonly OrderStatus[];
/** May or may not exist at Alpaca. */
const UNSENT = ["planned", "submitting", "unknown"] as const satisfies readonly OrderStatus[];

/** Alpaca's starting rate for market orders. It comes off what you receive: coin on a buy, dollars on a sale. */
export const CRYPTO_FEE = 0.0025;

/** The fee on a crypto buy, in coin, rounded up to the ninth decimal as Alpaca does. */
export const coinFee = (qty: number) => Math.ceil(qty * CRYPTO_FEE * 1e9 - 1e-6) / 1e9;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Context = { lease: Lease; errors: string[] };

function note(ctx: Context, o: Order, e: unknown) {
  if (e instanceof LeaseLost) throw e;
  ctx.errors.push(`${o.side} ${o.symbol}: ${message(e)}`);
}

/** Moves an order on only if it's still where we last saw it. False means someone else moved it. */
async function move(o: Order, from: readonly OrderStatus[], set: Partial<Order>): Promise<boolean> {
  const rows = await db
    .update(orders)
    .set(set)
    .where(and(eq(orders.id, o.id), inArray(orders.status, [...from]), eq(orders.attempts, set.attempts != null ? set.attempts - 1 : o.attempts)))
    .returning({ id: orders.id });
  return rows.length > 0;
}

const adopt = (o: Order, remote: AlpacaOrder) =>
  move(o, UNSENT, { status: "submitted", alpacaOrderId: remote.id, error: null, submittedAt: o.submittedAt ?? new Date() });

/** Sends one order. Every way this can go wrong leaves a state that `resume` knows how to finish. */
async function send(ctx: Context, order: Order): Promise<void> {
  await ctx.lease.renew();
  const o: Order = { ...order, status: "submitting", attempts: order.attempts + 1, submittedAt: new Date() };
  if (!(await move(order, UNSENT, { status: o.status, attempts: o.attempts, submittedAt: o.submittedAt }))) return;
  let remote: AlpacaOrder;
  try {
    remote = await alpaca.submit({ clientOrderId: o.clientOrderId!, symbol: o.symbol, side: o.side, qty: o.qty, notional: o.notional });
  } catch (e) {
    const outcome = e instanceof AlpacaError ? e.outcome : "unknown";
    const duplicate = e instanceof AlpacaError && e.duplicate;
    if (!duplicate) note(ctx, o, e);
    // A duplicate means an earlier attempt got through, so the next look-up will find it.
    const status = duplicate ? "unknown" : outcome === "refused" ? "rejected" : outcome === "retry" ? "planned" : "unknown";
    await move(o, ["submitting"], { status, error: message(e) });
    if (duplicate) {
      const found = await alpaca.findOrder(o.clientOrderId!);
      if (found) await adopt(o, found);
    }
    return;
  }
  try {
    await adopt(o, remote);
  } catch (e) {
    note(ctx, o, `Alpaca has it, but saving that failed: ${message(e)}`);
    // If this fails too, the row stays `submitting`, which is resolved the same way.
    await move(o, ["submitting"], { status: "unknown", error: message(e) }).catch(() => {});
  }
}

/** A buy waits for the sells that pay for it to reach Alpaca, and isn't sent if one didn't. */
async function funding(o: Order): Promise<"ready" | "wait" | string> {
  if (!o.fundedBy?.length) return "ready";
  const sells = await db.select().from(orders).where(inArray(orders.id, o.fundedBy));
  const failed = sells.find((s) => ["rejected", "expired", "skipped", "canceled", "partial"].includes(s.status));
  if (failed) return `the ${failed.symbol} sale that pays for it ${failed.status === "partial" ? "only partly filled" : `was ${failed.status}`}`;
  return sells.every((s) => s.status === "submitted" || s.status === "filled") ? "ready" : "wait";
}

/** Sends a plan that was just saved: sells, then the buys they fund. */
export async function sendPlan(ctx: Context, portfolioId: string, decidedT: number): Promise<void> {
  for (const side of ["sell", "buy"] as const) {
    const rows = await db
      .select()
      .from(orders)
      .where(and(eq(orders.portfolioId, portfolioId), eq(orders.decidedT, decidedT), eq(orders.side, side), eq(orders.status, "planned")));
    for (const o of rows) await sendIfFunded(ctx, o);
  }
}

async function sendIfFunded(ctx: Context, o: Order): Promise<void> {
  try {
    const state = await funding(o);
    if (state === "ready") await send(ctx, o);
    else if (state !== "wait") await move(o, UNSENT, { status: "skipped", error: state });
  } catch (e) {
    note(ctx, o, e);
  }
}

/** Alpaca can take a moment to list an order, so don't give up on one sent more recently than this. */
const SETTLE_MS = 2 * 60_000;

/**
 * Finishes what an earlier cycle started. Each order that may or may not have reached Alpaca is
 * looked up: found, it's adopted; absent, it's sent again if it would still fill at the open it was
 * meant for, and otherwise expires with a reason.
 */
export async function resume(ctx: Context): Promise<void> {
  const rows = await db
    .select({ o: orders, portfolio: portfolios.status })
    .from(orders)
    .innerJoin(portfolios, eq(orders.portfolioId, portfolios.id))
    .where(inArray(orders.status, [...UNSENT]))
    .orderBy(orders.createdAt);
  // Sells first, so the buys waiting on them can go in the same pass.
  rows.sort((a, b) => Number(a.o.side === "buy") - Number(b.o.side === "buy"));
  const deadlines = new Map<number, Date>();
  for (const { o, portfolio } of rows) {
    try {
      await ctx.lease.renew();
      const found = await alpaca.findOrder(o.clientOrderId ?? o.id);
      if (found) {
        await adopt(o, found);
        continue;
      }
      const late = portfolio !== "active" ? `the portfolio was ${portfolio} before it was sent` : await tooLate(o, deadlines);
      if (!late) await sendIfFunded(ctx, o);
      else if (o.status === "planned" || !o.submittedAt || Date.now() - o.submittedAt.getTime() > SETTLE_MS) {
        await move(o, UNSENT, { status: "expired", error: `never reached Alpaca: ${late}${o.error ? ` (last error: ${o.error})` : ""}` });
      }
    } catch (e) {
      note(ctx, o, e);
    }
  }
}

/**
 * Whether the fill an order was meant for has gone by. For stocks that's the first session after
 * the bar it was decided on, per Alpaca's calendar, so weekends and holidays don't expire it. For
 * crypto it's the day after the bar.
 */
async function tooLate(o: Order, deadlines: Map<number, Date>): Promise<string | null> {
  let deadline = isCrypto(o.symbol) ? new Date((o.decidedT + 2 * DAY) * 1000) : deadlines.get(o.decidedT);
  if (!deadline) {
    const [session] = await alpaca.calendar(isoDate(o.decidedT + DAY), isoDate(o.decidedT + 10 * DAY));
    if (!session) throw new Error(`Alpaca's calendar has no session after ${isoDate(o.decidedT)}`);
    deadline = newYorkTime(session.date, session.close);
    deadlines.set(o.decidedT, deadline);
  }
  return Date.now() < deadline.getTime() ? null : `its time to fill ended ${deadline.toISOString().slice(0, 16)}Z`;
}

/** Alpaca statuses after which nothing more can fill. Any other, known or new, counts as open. */
const FINAL: Record<string, OrderStatus> = { filled: "filled", canceled: "canceled", expired: "expired", rejected: "rejected" };

/** Books new fills of every open order. Returns how many orders changed. */
export async function settle(ctx: Context): Promise<number> {
  const open = await db.select().from(orders).where(eq(orders.status, "submitted")).orderBy(orders.submittedAt);
  let changed = 0;
  for (const o of open) {
    try {
      await ctx.lease.renew();
      if (await book(o.id, await alpaca.getOrder(o.alpacaOrderId!))) changed++;
    } catch (e) {
      note(ctx, o, e);
    }
  }
  return changed;
}

/**
 * Brings an order and its portfolio up to date with Alpaca's view of it. Alpaca reports the total
 * filled so far, so we book the difference from what we booked before; reading the same report
 * twice, or an older one late, books nothing.
 */
export async function book(orderId: string, remote: AlpacaOrder): Promise<boolean> {
  return transact(async (tx) => {
    const o = await tx.query.orders.findFirst({ where: eq(orders.id, orderId) });
    if (!o || o.status !== "submitted" || o.alpacaOrderId !== remote.id) return false;
    const remoteQty = Number(remote.filled_qty) || 0;
    const remoteCost = remoteQty * (Number(remote.filled_avg_price) || 0);
    if (remoteQty > 0 && !(remoteCost > 0)) throw new Error("Alpaca reports a fill without a price");
    if (remote.status === "filled" && remoteQty === 0) throw new Error("Alpaca says it filled, but not how much");

    const before = o.fillQty ?? 0;
    const total = o.priorQty + remoteQty;
    const cost = o.priorCost + remoteCost;
    const qty = total - before;
    const at = new Date(remote.filled_at ?? remote.updated_at ?? Date.now());
    const set: Partial<Order> = {};

    if (qty > 1e-12) {
      const dollars = cost - before * (o.fillPrice ?? 0);
      const price = dollars / qty;
      const t = tradingDate(o.symbol, at);
      const common = { symbol: o.symbol, price, orderId: o.id, t };
      const ref = `${remote.id}:${remote.filled_qty}`;
      const entries: Omit<Entry, "portfolioId" | "realized">[] = [
        { ...common, ref: `fill:${ref}`, kind: "fill", qty: o.side === "buy" ? qty : -qty, cash: o.side === "buy" ? -dollars : dollars },
      ];
      if (isCrypto(o.symbol)) {
        const fee = { ...common, ref: `fee:${ref}`, kind: "fee" as const };
        if (o.side === "buy") {
          const coin = coinFee(qty);
          entries.push({ ...fee, qty: -coin, fee: coin * price, note: "Alpaca's fee, taken in coin." });
        } else {
          entries.push({ ...fee, cash: -dollars * CRYPTO_FEE, fee: dollars * CRYPTO_FEE, note: "Alpaca's fee, taken from the proceeds." });
        }
      }
      await post(tx, o.portfolioId, entries);
      Object.assign(set, { fillQty: total, fillPrice: cost / total, filledAt: at });
    }

    const final = FINAL[remote.status];
    if (final) {
      set.status = total > 0 && final !== "filled" ? "partial" : final;
      if (final !== "filled") set.error = `${final} at Alpaca${total > 0 ? " after filling in part" : ""}`;
    } else if (remote.status === "replaced" && remote.replaced_by) {
      // Changed from outside, on Alpaca's dashboard. The replacement counts its fills from zero.
      Object.assign(set, { alpacaOrderId: remote.replaced_by, priorQty: total, priorCost: cost });
    }
    if (!Object.keys(set).length) return false;
    await tx.update(orders).set(set).where(eq(orders.id, o.id));
    return true;
  });
}

/** Hours an order may stay unfinished before someone should look. Stock orders wait out long weekends. */
export function isStuck(o: Pick<Order, "symbol" | "status" | "createdAt">, now = Date.now()): boolean {
  const hours = (now - o.createdAt.getTime()) / 3_600_000;
  if (o.status === "unknown" || o.status === "submitting") return hours > 1;
  return hours > (isCrypto(o.symbol) ? 6 : 97);
}

