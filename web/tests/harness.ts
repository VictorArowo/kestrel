// A temporary database, a fake Alpaca and a fake engine. `fetch` is replaced before anything else
// loads and refuses every other host, so a test can't reach the real services.

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Client, Transaction } from "@libsql/client";
import type { Book, CorporateAction, EngineOrder, StrategySpec } from "@/lib/engine";
import type { AlpacaOrder } from "@/paper/alpaca";

const dir = mkdtempSync(path.join(tmpdir(), "kestrel-test-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
process.env.DATABASE_URL = `file:${dir}/test.db`;
process.env.APCA_API_KEY_ID = "fake";
process.env.APCA_API_SECRET_KEY = "fake";
process.env.KESTREL_ENGINE_URL = "http://engine.test";
delete process.env.DATABASE_AUTH_TOKEN;
delete process.env.KESTREL_ENGINE_TOKEN;

export const DAY = 86_400;
export const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000;

/** The clock everything under test reads. Real timers keep running. */
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const RealDate = Date;
globalThis.Date = new Proxy(RealDate, {
  construct: (target, args) => (args.length ? Reflect.construct(target, args) : new target(realNow() + offset)),
});
export function setClock(iso: string) {
  offset = RealDate.parse(iso) - realNow();
}
export const advance = (hours: number) => void (offset += hours * 3_600_000);

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
export const refuse = (message: string, status = 403) => json({ message }, status);

/** Alpaca, down to the behaviour that matters: unique client ids, balances, and fees taken in coin. */
export const broker = {
  orders: new Map<string, AlpacaOrder>(),
  /** Every POST that arrived, accepted or not. */
  submits: [] as { client_order_id: string; symbol: string; side: string; qty?: string; notional?: string }[],
  held: new Map<string, number>(),
  cash: 100_000,
  /** Fill crypto on arrival at these prices, as Alpaca does. */
  fillAt: null as Record<string, number> | null,
  /** Replaces the reply to a submission. `accept` puts the order on the book first. */
  onSubmit: null as null | ((o: AlpacaOrder, accept: () => void) => Response | void | Promise<Response | void>),
  /** Runs before any reply to a GET. */
  onGet: null as null | ((path: string) => Response | void | Promise<Response | void>),
  /** How many ninths-of-a-decimal Alpaca rounds the buy fee up by, beyond ours. */
  extraFee: 0,
};

const key = (s: string) => s.replace("/", "");
let ids = 0;

export function fill(o: AlpacaOrder, total: number, price: number, status = "filled") {
  const before = Number(o.filled_qty);
  const spent = before * Number(o.filled_avg_price ?? 0);
  const more = total - before;
  const dollars = total * price - spent;
  const crypto = o.symbol.includes("/");
  const at = broker.held.get(key(o.symbol)) ?? 0;
  if (o.side === "buy") {
    const fee = crypto ? (Math.ceil(more * 0.0025 * 1e9 - 1e-6) + broker.extraFee) / 1e9 : 0;
    broker.held.set(key(o.symbol), at + more - fee);
    broker.cash -= dollars;
  } else {
    broker.held.set(key(o.symbol), at - more);
    broker.cash += dollars * (crypto ? 0.9975 : 1);
  }
  Object.assign(o, { filled_qty: String(total), filled_avg_price: String(price), status, filled_at: new Date().toISOString() });
}

export const openOrders = () => [...broker.orders.values()].filter((o) => ["accepted", "partially_filled"].includes(o.status));

async function alpaca(url: URL, init?: RequestInit): Promise<Response> {
  if (init?.method === "POST" && url.pathname === "/v2/orders") {
    const b = JSON.parse(String(init.body));
    broker.submits.push(b);
    const o: AlpacaOrder = {
      id: `alp-${++ids}`,
      client_order_id: b.client_order_id,
      symbol: b.symbol,
      side: b.side,
      status: "accepted",
      qty: b.qty ?? null,
      notional: b.notional ?? null,
      filled_qty: "0",
      filled_avg_price: null,
      filled_at: null,
    };
    if ([...broker.orders.values()].some((x) => x.client_order_id === b.client_order_id)) return refuse("client_order_id must be unique", 422);
    const accept = () => {
      broker.orders.set(o.id, o);
      const price = broker.fillAt?.[o.symbol];
      if (price) fill(o, o.qty ? Number(o.qty) : Number((Number(o.notional) / price).toFixed(9)), price);
    };
    const reply = await broker.onSubmit?.(o, accept);
    if (reply) return reply;
    if (o.side === "sell") {
      const spoken = openOrders().filter((x) => x.side === "sell" && x.symbol === o.symbol).reduce((s, x) => s + Number(x.qty) - Number(x.filled_qty), 0);
      const available = (broker.held.get(key(o.symbol)) ?? 0) - spoken;
      if (Number(o.qty) > available + 1e-12) return refuse(`insufficient balance for ${o.symbol} (requested: ${o.qty}, available: ${available.toFixed(9)})`);
    }
    accept();
    return json(o);
  }
  const reply = await broker.onGet?.(url.pathname);
  if (reply) return reply;
  if (url.pathname === "/v2/account") return json({ status: "ACTIVE", cash: String(broker.cash), buying_power: "0", equity: "0" });
  if (url.pathname === "/v2/positions") {
    return json([...broker.held].filter(([, q]) => Math.abs(q) > 1e-10).map(([symbol, q]) => ({ symbol, qty: q.toFixed(9) })));
  }
  if (url.pathname === "/v2/calendar") {
    const out = [];
    for (let t = day(url.searchParams.get("start")!); t <= day(url.searchParams.get("end")!); t += DAY) {
      const date = new Date(t * 1000);
      if (![0, 6].includes(date.getUTCDay())) out.push({ date: date.toISOString().slice(0, 10), open: "09:30", close: "16:00" });
    }
    return json(out);
  }
  const wanted = url.searchParams.get("client_order_id");
  const found = [...broker.orders.values()].find((o) => (wanted ? o.client_order_id === wanted : o.id === url.pathname.split("/").pop()));
  return found ? json(found) : refuse("order not found", 404);
}

type DecideBody = { strategy: StrategySpec; book: Book; last_decided_t?: number | null };
export const engine = {
  /** Answers /v1/decide. */
  decide: null as null | ((body: DecideBody) => unknown),
  actions: [] as CorporateAction[],
  /** Set to make /v1/actions fail with this status. */
  actionsFail: 0,
};

/** An engine reply for a bar: the orders, and the book marked at `prices`. */
export const bar =
  (iso: string, orders: EngineOrder[], prices: Record<string, number>, extra: Record<string, unknown> = {}) =>
  ({ book }: DecideBody) => ({
    t: day(iso),
    date: iso,
    prev_t: day(iso) - DAY,
    orders,
    prices,
    equity: book.cash + Object.entries(book.positions).reduce((s, [k, p]) => s + p.qty * (prices[k] ?? p.entry_price), 0),
    engine_version: "test",
    ...extra,
  });

export const buy = (symbol: string, dollars: number): EngineOrder => ({ symbol, type: "buy", dollars, reason: "rule 1" });
export const sell = (symbol: string, fraction = 1): EngineOrder => ({ symbol, type: "sell", fraction, reason: "rule 2" });
export const target = (symbol: string, weight: number): EngineOrder => ({ symbol, type: "target", weight, reason: "rule 3: rebalance" });

async function route(url: URL, init?: RequestInit): Promise<Response> {
  if (url.hostname === "paper-api.alpaca.markets") return alpaca(url, init);
  if (url.hostname === "engine.test" && url.pathname === "/v1/decide") return json(engine.decide!(JSON.parse(String(init!.body))));
  if (url.hostname === "engine.test" && url.pathname === "/v1/actions") {
    if (engine.actionsFail) return json({ error: "no" }, engine.actionsFail);
    const symbols = url.searchParams.get("symbols")!.split(",");
    return json({ actions: engine.actions.filter((a) => symbols.includes(a.symbol) && a.date >= url.searchParams.get("start")! && a.date <= url.searchParams.get("end")!) });
  }
  throw new Error(`a test tried to reach ${url.host}${url.pathname}`);
}

// Crash simulation. Inside `untilCrash`, every database call and request counts as a step. At step
// N the process "dies": that call, and every later one, never returns, and an open transaction is
// rolled back as SQLite does for a dead process. Odd steps die before the call happens and even
// steps after it, before the caller learns the result.
type Doom = { at: number; step: number; dead: boolean; died: () => void; tx: Transaction | null };
const doom = new AsyncLocalStorage<Doom>();
const forever = () => new Promise<never>(() => {});

async function step<T>(call: () => Promise<T>): Promise<T> {
  const d = doom.getStore();
  if (!d) return call();
  const die = async () => {
    d.dead = true;
    await d.tx?.rollback().catch(() => {});
    d.died();
    return forever();
  };
  if (d.dead) return forever();
  if (++d.step === d.at) return die();
  const result = await call();
  if (++d.step === d.at) return die();
  return result;
}

/** Runs `fn` and kills it at step `at`. False if it finished before getting that far. */
export async function untilCrash(at: number, fn: () => Promise<unknown>): Promise<boolean> {
  let died!: () => void;
  const death = new Promise<true>((r) => (died = () => r(true)));
  const d: Doom = { at, step: 0, dead: false, died, tx: null };
  return Promise.race([death, doom.run(d, async () => (await fn(), false))]);
}

globalThis.fetch = ((input: string | URL, init?: RequestInit) => step(() => route(new URL(String(input)), init))) as typeof fetch;

function watch(client: Client): Client {
  return new Proxy(client, {
    get(target, prop) {
      if (prop === "execute") return (...a: Parameters<Client["execute"]>) => step(() => target.execute(...a));
      if (prop === "transaction") {
        return () =>
          step(async () => {
            const tx = await target.transaction("write");
            const d = doom.getStore();
            if (d) d.tx = tx;
            return new Proxy(tx, {
              get(t, p) {
                if (p === "execute") return (s: Parameters<Transaction["execute"]>[0]) => step(() => t.execute(s));
                if (p === "commit") {
                  return () =>
                    step(async () => {
                      await t.commit();
                      if (d) d.tx = null;
                    });
                }
                const v = Reflect.get(t, p, t);
                return typeof v === "function" ? v.bind(t) : v;
              },
            });
          });
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

export async function setup() {
  const { createClient } = await import("@libsql/client");
  const { drizzle } = await import("drizzle-orm/libsql");
  const { migrate } = await import("drizzle-orm/libsql/migrator");
  const d = await import("@/db");
  const { eq } = await import("drizzle-orm");
  const client = createClient({ url: process.env.DATABASE_URL!, timeout: 500 });
  // Durability isn't what these tests are about, and syncing dominates their run time.
  await client.executeMultiple("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF;");
  (globalThis as { db?: unknown }).db = drizzle(watch(client), { schema: d });
  await migrate(d.db, { migrationsFolder: path.join(import.meta.dirname, "../drizzle") });

  const { runCycle, reconcileNow } = await import("@/paper/cycle");
  const { history, rebuild, post } = await import("@/paper/ledger");
  const { transact } = await import("@/paper/store");

  /** A portfolio, optionally already holding things that Alpaca holds too. */
  async function deploy(cash: number, held: Record<string, { qty: number; price: number; since?: string }> = {}, spec: Partial<StrategySpec> = {}) {
    const full: StrategySpec = { name: "test", universe: { symbols: ["SPY"] }, rules: [], ...spec };
    const [s] = await d.db.insert(d.strategies).values({ name: full.name, spec: full, description: [], backtest: {} as never }).returning();
    const cost = Object.values(held).reduce((sum, h) => sum + h.qty * h.price, 0);
    const [p] = await d.db
      .insert(d.portfolios)
      .values({ strategyId: s.id, name: full.name, spec: full, initialCash: cash + cost, book: { cash: cash + cost, positions: {} } })
      .returning();
    broker.cash -= cost;
    for (const [symbol, h] of Object.entries(held)) {
      broker.held.set(key(symbol), (broker.held.get(key(symbol)) ?? 0) + h.qty);
      await transact((tx) =>
        post(tx, p.id, [{ ref: `opening:${p.id}:${symbol}`, kind: "fill", symbol, qty: h.qty, cash: -h.qty * h.price, price: h.price, t: day(h.since ?? "2026-01-02") }]),
      );
    }
    return p.id;
  }

  const portfolio = async (id: string) => (await d.db.query.portfolios.findFirst({ where: eq(d.portfolios.id, id) }))!;
  const ordersOf = (id: string) => d.db.select().from(d.orders).where(eq(d.orders.portfolioId, id)).orderBy(d.orders.createdAt);
  const equityOf = (id: string) => d.db.select().from(d.equitySnapshots).where(eq(d.equitySnapshots.portfolioId, id)).orderBy(d.equitySnapshots.t);
  const ledgerOf = (id: string) => history(d.db, id);
  const rebuilt = async (id: string) => rebuild((await portfolio(id)).initialCash, await ledgerOf(id));

  /** A clean slate: earlier tests' portfolios stop, and nothing they did is left at the broker. */
  async function reset() {
    await d.db.delete(d.leases);
    await d.db.delete(d.reconciliations);
    await d.db.delete(d.paperRuns);
    await client.executeMultiple("DROP TRIGGER ledger_no_delete; DELETE FROM ledger; CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'the ledger is append-only'); END;");
    await d.db.delete(d.portfolios);
    Object.assign(broker, { submits: [], cash: 100_000, fillAt: null, onSubmit: null, onGet: null, extraFee: 0 });
    broker.orders.clear();
    broker.held.clear();
    Object.assign(engine, { decide: null, actions: [], actionsFail: 0 });
  }

  return { ...d, eq, client, runCycle, reconcileNow, deploy, portfolio, ordersOf, equityOf, ledgerOf, rebuilt, reset };
}
export type Kit = Awaited<ReturnType<typeof setup>>;
