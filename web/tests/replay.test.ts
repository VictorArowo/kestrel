// Drives the real cycle over weeks of made-up markets, killing it along the way. Whatever happens,
// the ledger, the books and the broker have to agree, and each decision reaches the broker once.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { EngineOrder } from "@/lib/engine";
import { bar, broker, buy, day, DAY, engine, fill, type Kit, openOrders, sell, setClock, setup, target, untilCrash } from "./harness";

let k: Kit;
beforeEach(async () => {
  k ??= await setup();
  await k.reset();
});

const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const at = (t: number, time: string) => setClock(`${iso(t)}T${time}:00Z`);
const near = (a: number, b: number, tolerance: number, what: string) => assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${a} isn't ${b}`);

/** Everything the broker accepted, by client id. A decision sent twice would have two ids here. */
const accepted = () => [...broker.orders.values()].map((o) => `${o.client_order_id} ${o.symbol} ${o.side}`).sort();

/** The heart of it: books equal their ledgers, and together they equal the account. */
async function agree(ids: string[]) {
  const held = new Map<string, number>();
  let traded = 0;
  for (const id of ids) {
    const p = await k.portfolio(id);
    assert.deepEqual(p.book, await k.rebuilt(id));
    traded += p.book.cash - p.initialCash;
    for (const [s, x] of Object.entries(p.book.positions)) held.set(s.replace("/", ""), (held.get(s.replace("/", "")) ?? 0) + x.qty);
  }
  for (const s of new Set([...held.keys(), ...broker.held.keys()])) near(held.get(s) ?? 0, broker.held.get(s) ?? 0, 2e-8, s);
  near(traded, broker.cash - 100_000, 1e-6, "cash");
  // One order per portfolio, bar and symbol, whatever its id.
  const rows = (await Promise.all(ids.map((id) => k.ordersOf(id)))).flat().filter((o) => o.alpacaOrderId);
  assert.equal(new Set(rows.map((o) => `${o.portfolioId}${o.decidedT}${o.symbol}`)).size, rows.length);
  assert.equal(rows.length, broker.orders.size, "an order at the broker that we don't know of");
}

/** Lets a dead cycle's lease run out, then runs one that isn't killed. */
async function recover() {
  await k.db.update(k.leases).set({ expiresAt: new Date(Date.now() - 1) });
  return k.runCycle();
}

test("killed at every step of deciding, sending and booking, one day ends the same way", async () => {
  async function scenario(crashAt: number, phase: "decide" | "settle") {
    await k.reset();
    at(day("2026-10-06"), "01:00");
    const id = await k.deploy(1_000, { SPY: { qty: 100, price: 100 } }, { universe: { symbols: ["SPY", "QQQ", "BTC/USD"] } });
    broker.fillAt = { "BTC/USD": 50_000 };
    engine.decide = bar("2026-10-05", [sell("SPY", 0.5), buy("BTC/USD", 900), target("QQQ", 0.4)], { SPY: 100, QQQ: 100, "BTC/USD": 50_000 });
    let reached = true;
    if (phase === "decide") reached = await untilCrash(crashAt, k.runCycle);
    await recover();
    at(day("2026-10-06"), "14:00");
    for (const o of openOrders()) fill(o, o.qty ? Number(o.qty) : Number(o.notional) / 101, 101);
    if (phase === "settle") reached = await untilCrash(crashAt, k.runCycle);
    assert.deepEqual((await recover()).errors, []);
    await k.runCycle();
    await agree([id]);
    const orders = (await k.ordersOf(id)).map((o) => `${o.side} ${o.symbol} ${o.status} ${o.fillQty}`).sort();
    return { reached, book: (await k.portfolio(id)).book, orders, equity: (await k.equityOf(id)).map((e) => e.equity) };
  }

  const { reached, ...calm } = await scenario(Infinity, "decide");
  assert.equal(reached, false);
  assert.equal(calm.orders.length, 3);
  let steps = 0;
  for (const phase of ["decide", "settle"] as const) {
    for (let at = 1; ; at++) {
      const { reached, ...result } = await scenario(at, phase);
      assert.deepEqual(result, calm, `killed at step ${at} of ${phase}`);
      if (!reached) break;
      steps++;
    }
  }
  assert.ok(steps > 80, `only ${steps} steps were tried`);
});

test("sixty days, two portfolios, a split and a dividend: killing most cycles changes nothing", async () => {
  const START = day("2026-07-01");
  const DAYS = 60;
  const SPLIT = day("2026-07-20");
  const DIVIDEND = day("2026-08-04");

  // Prices that look like prices, the same for every run.
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const closes = new Map<string, number[]>();
  for (const [s, start, swing] of [["SPY", 500, 0.02], ["QQQ", 400, 0.03], ["BTC/USD", 80_000, 0.06]] as const) {
    let price: number = start;
    closes.set(s, Array.from({ length: DAYS + 1 }, () => (price = Number((price * (1 + (random() - 0.5) * swing)).toFixed(2)))));
  }
  const weekday = (t: number) => ![0, 6].includes(new Date(t * 1000).getUTCDay());
  const trades = (s: string, t: number) => s.includes("/") || weekday(t);
  const price = (s: string, t: number) => closes.get(s)![Math.round((t - START) / DAY)] / (s === "SPY" && t >= SPLIT ? 4 : 1);

  async function run(kill: boolean) {
    await k.reset();
    engine.actions = [
      { symbol: "SPY", kind: "split", date: iso(SPLIT), ratio: 4 },
      { symbol: "SPY", kind: "dividend", date: iso(DIVIDEND), cash_per_share: 0.4 },
    ];
    at(START, "12:00");
    const spec = { universe: { symbols: ["SPY", "QQQ", "BTC/USD"] } };
    const ids = [await k.deploy(50_000, {}, { ...spec, name: "one" }), await k.deploy(20_000, {}, { ...spec, name: "two" })];
    let killed = 0;
    let turn = 0;
    const cycle = async () => {
      // A different step each time, so over the run the crashes land everywhere.
      if (kill && (await untilCrash(1 + ((turn++ * 17) % 97), k.runCycle))) {
        killed++;
        await recover();
      } else if (!kill) await k.runCycle();
    };

    for (let t = START; t < START + DAYS * DAY; t += DAY) {
      // Morning: the split takes effect, queued orders fill at the open, a cycle books them.
      if (t === SPLIT) broker.held.set("SPY", (broker.held.get("SPY") ?? 0) * 4);
      if (t === DIVIDEND) {
        assert.ok(broker.held.get("SPY")! > 0, "the dividend needs a position");
        broker.cash += broker.held.get("SPY")! * 0.4;
      }
      at(t, "12:00");
      await cycle();
      at(t, "14:00");
      for (const o of openOrders()) {
        if (!trades(o.symbol, t)) continue;
        const open = price(o.symbol, t) * 1.001;
        const total = o.qty ? Number(o.qty) : Number((Number(o.notional) / open).toFixed(9));
        // Now and then an order fills in two pieces, with a cycle in between.
        if (trades("SPY", t) && new Date(t * 1000).getUTCDate() % 3 === 0) {
          fill(o, Number((total * 0.3).toFixed(9)), open * 0.999, "partially_filled");
          await cycle();
        }
        fill(o, total, open);
      }
      await cycle();

      // After the close: a rule that depends on the book, the date and the prices.
      const prices = Object.fromEntries([...closes.keys()].map((s) => [s, price(s, t)]));
      const stocks = weekday(t);
      const n = Math.round((t - START) / DAY);
      broker.fillAt = { "BTC/USD": price("BTC/USD", t) * 1.0005 };
      engine.decide = (b) => {
        const out: EngineOrder[] = [];
        if (stocks && n % 5 === 0) out.push(target("SPY", n % 2 ? 0.2 : 0.5), target("QQQ", n % 2 ? 0.45 : 0.1));
        if (n % 4 === 1) out.push(b.book.positions["BTC/USD"] ? sell("BTC/USD", n % 8 === 1 ? 1 : 0.4) : buy("BTC/USD", b.book.cash * 0.5));
        return bar(iso(t), out, prices)(b);
      };
      at(t + DAY, "01:00");
      await cycle();
      if (kill) await agreeOnceSettled(ids);
    }
    at(START + (DAYS + 2) * DAY, "15:00");
    for (const o of openOrders()) fill(o, o.qty ? Number(o.qty) : Number((Number(o.notional) / 100).toFixed(9)), 100);
    await k.runCycle();
    await k.runCycle();
    await agree(ids);
    assert.equal((await k.reconcileNow())!.status, "ok");
    const books = [];
    for (const id of ids) books.push({ book: (await k.portfolio(id)).book, equity: (await k.equityOf(id)).map((e) => e.equity) });
    const names = new Map(ids.map((id, i) => [id, `p${i}`]));
    const sent = accepted().map((s) => s.replace(/^[0-9a-f-]{36}/, (id) => names.get(id)!)).sort();
    return { killed, books, sent };
  }

  /** Mid-run, orders may still be waiting for an open. Everything else must already add up. */
  async function agreeOnceSettled(ids: string[]) {
    const unsettled = (await Promise.all(ids.map((id) => k.ordersOf(id)))).flat().some((o) => o.status === "submitted");
    if (!unsettled && !openOrders().length) await agree(ids);
  }

  const calm = await run(false);
  const chaos = await run(true);
  assert.ok(calm.sent.length > 40, `only ${calm.sent.length} orders`);
  assert.ok(chaos.killed > 100, `only ${chaos.killed} crashes`);
  assert.deepEqual(chaos.sent, calm.sent);
  assert.equal(calm.books[0].equity.length, DAYS);
  for (const [i, { book, equity }] of chaos.books.entries()) {
    const want = calm.books[i];
    near(book.cash, want.book.cash, 1e-3, "cash");
    assert.deepEqual(Object.keys(book.positions).sort(), Object.keys(want.book.positions).sort());
    for (const [s, p] of Object.entries(book.positions)) near(p.qty, want.book.positions[s].qty, 1e-6, s);
    assert.equal(equity.length, DAYS);
    equity.forEach((v, n) => near(v, want.equity[n], 1e-3, `equity on day ${n}`));
  }
});
