import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { LedgerRow } from "@/paper/ledger";
import { advance, bar, broker, buy, day, engine, fill, type Kit, openOrders, sell, setClock, setup } from "./harness";

let k: Kit;
beforeEach(async () => {
  k ??= await setup();
  await k.reset();
  setClock("2026-10-06T01:00:00Z");
  engine.decide = bar("2026-10-05", [], {});
});

const near = (a: number, b: number, tolerance = 1e-9) => assert.ok(Math.abs(a - b) <= tolerance, `${a} isn't ${b}`);
const sum = (rows: LedgerRow[], f: (r: LedgerRow) => number) => rows.reduce((s, r) => s + f(r), 0);
const item = (r: { items: { name: string }[] } | null, name: string) => r!.items.find((i) => i.name === name) as { status: string; note?: string; book: number; alpaca: number } | undefined;

test("crypto fees come out of the coin on a buy and the dollars on a sale, so a full exit goes through", async () => {
  const id = await k.deploy(10_000);
  broker.fillAt = { "BTC/USD": 50_000 };
  engine.decide = bar("2026-10-05", [buy("BTC/USD", 5000)], { "BTC/USD": 50_000 });
  await k.runCycle();
  await k.runCycle();
  let { book } = await k.portfolio(id);
  near(book.positions["BTC/USD"].qty, 0.09975);
  near(book.positions["BTC/USD"].entry_fees, 12.5, 1e-6);
  assert.deepEqual([book.cash, book.positions["BTC/USD"].entry_price], [5000, 50_000]);

  setClock("2026-10-07T01:00:00Z");
  broker.fillAt = { "BTC/USD": 40_000 };
  engine.decide = bar("2026-10-06", [sell("BTC/USD")], { "BTC/USD": 40_000 });
  const r = await k.runCycle();
  assert.deepEqual(r.errors, []);
  await k.runCycle();
  ({ book } = await k.portfolio(id));
  assert.deepEqual(book.positions, {});
  near(book.cash, 5000 + 0.09975 * 40_000 * 0.9975, 1e-6);
  const rows = await k.ledgerOf(id);
  near(sum(rows, (x) => x.realized), book.cash - 10_000, 1e-6);
  near(sum(rows, (x) => x.fee), 12.5 + 0.09975 * 40_000 * 0.0025, 1e-6);
  assert.deepEqual(book, await k.rebuilt(id));
  near(broker.cash - 100_000, book.cash - 10_000, 1e-6);
});

test("fee rounding is picked up before the position is sold", async () => {
  const id = await k.deploy(10_000);
  Object.assign(broker, { fillAt: { "BTC/USD": 50_000 }, extraFee: 2 });
  engine.decide = bar("2026-10-05", [buy("BTC/USD", 5000)], { "BTC/USD": 50_000 });
  await k.runCycle();
  assert.equal((await k.runCycle()).reconciled, "repaired");
  const adjustment = (await k.ledgerOf(id)).find((r) => r.kind === "adjustment")!;
  near(adjustment.qty, -2e-9, 1e-12);
  setClock("2026-10-07T01:00:00Z");
  engine.decide = bar("2026-10-06", [sell("BTC/USD")], { "BTC/USD": 50_000 });
  await k.runCycle();
  assert.deepEqual((await k.runCycle()).errors, []);
  assert.deepEqual((await k.portfolio(id)).book.positions, {});
  assert.deepEqual((await k.portfolio(id)).book, await k.rebuilt(id));
});

test("a stock fill is dated in New York and a crypto fill in UTC", async () => {
  const { tradingDate, newYorkTime } = await import("@/paper/dates");
  const late = new Date("2026-10-07T00:30:00Z");
  assert.equal(tradingDate("SPY", late), day("2026-10-06"));
  assert.equal(tradingDate("BTC/USD", late), day("2026-10-07"));
  assert.equal(newYorkTime("2026-07-01", "16:00").toISOString(), "2026-07-01T20:00:00.000Z");
  assert.equal(newYorkTime("2026-12-01", "13:00").toISOString(), "2026-12-01T18:00:00.000Z");
});

test("a 4:1 split is applied once, before deciding, so no stop fires", async () => {
  const id = await k.deploy(0, { NVDA: { qty: 10, price: 400, since: "2026-09-01" } });
  broker.held.set("NVDA", 40);
  engine.actions = [{ symbol: "NVDA", kind: "split", date: "2026-10-05", ratio: 4 }];
  engine.decide = (b) => {
    const p = b.book.positions.NVDA;
    return bar("2026-10-05", 100 / p.entry_price - 1 <= -0.1 ? [sell("NVDA")] : [], { NVDA: 100 })(b);
  };
  assert.deepEqual((await k.runCycle()).actions, ["test: NVDA split on 2026-10-05"]);
  assert.deepEqual((await k.runCycle()).actions, []);
  assert.deepEqual((await k.portfolio(id)).book.positions.NVDA, { qty: 40, entry_price: 100, entry_t: day("2026-09-01"), entry_fees: 0 });
  assert.equal((await k.equityOf(id))[0].equity, 4000);
  assert.equal(broker.submits.length, 0);
  assert.equal((await k.reconcileNow())!.status, "ok");
  assert.deepEqual((await k.portfolio(id)).book, await k.rebuilt(id));
});

test("a split heard about late only touches shares held going into it", async () => {
  const id = await k.deploy(10_000, { NVDA: { qty: 10, price: 400, since: "2026-09-01" } });
  broker.held.set("NVDA", 40);
  engine.decide = bar("2026-10-05", [{ symbol: "NVDA", type: "target", weight: 0.9, reason: "r" }], { NVDA: 400 });
  await k.runCycle();
  setClock("2026-10-06T14:00:00Z");
  fill(openOrders()[0], 20, 100);
  await k.runCycle();
  engine.actions = [{ symbol: "NVDA", kind: "split", date: "2026-10-06", ratio: 4 }];
  await k.runCycle();
  const p = (await k.portfolio(id)).book.positions.NVDA;
  near(p.qty, 60);
  near(p.entry_price, 100);
  near(p.qty, broker.held.get("NVDA")!);
});

test("a dividend goes to those who held before the ex-date, once, even after selling", async () => {
  const id = await k.deploy(0, { KO: { qty: 100, price: 60, since: "2026-09-01" } });
  const late = await k.deploy(0, { KO: { qty: 50, price: 60, since: "2026-10-06" } });
  engine.decide = (b) => bar("2026-10-05", b.book.positions.KO?.qty === 100 ? [sell("KO")] : [], { KO: 60 })(b);
  await k.runCycle();
  setClock("2026-10-06T14:00:00Z");
  fill(openOrders()[0], 100, 60);
  await k.runCycle();
  engine.actions = [{ symbol: "KO", kind: "dividend", date: "2026-10-06", cash_per_share: 0.5 }];
  await k.runCycle();
  await k.runCycle();
  assert.equal((await k.portfolio(id)).book.cash, 6050);
  assert.equal((await k.portfolio(late)).book.cash, 0);
  // Alpaca's paper account never paid it. That's shown, not hidden.
  const cash = item(await k.reconcileNow(), "cash")!;
  assert.equal(cash.status, "explained");
  assert.match(cash.note!, /\$50\.00 of dividends/);
});

test("stocks that couldn't be checked for splits aren't decided on; crypto carries on", async () => {
  await k.deploy(0, { SPY: { qty: 10, price: 100 } });
  const crypto = await k.deploy(1000, {}, { name: "coins" });
  engine.actionsFail = 502;
  const r = await k.runCycle();
  assert.deepEqual(r.decided.map((d) => d.portfolio), ["coins"]);
  assert.match(r.errors.join(), /splits and dividends weren't checked/);
  assert.ok((await k.portfolio(crypto)).lastDecidedT);
  engine.actionsFail = 404; // An engine from before the endpoint existed.
  assert.deepEqual((await k.runCycle()).decided.map((d) => d.portfolio), ["test"]);
});

test("reconciliation adds up every portfolio, stopped ones too, and leaves strangers alone", async () => {
  const { alerts } = await import("@/paper/alerts");
  await k.deploy(0, { SPY: { qty: 10, price: 100 } });
  const stopped = await k.deploy(0, { SPY: { qty: 5, price: 100 } });
  await k.db.update(k.portfolios).set({ status: "stopped" }).where(k.eq(k.portfolios.id, stopped));
  let r = await k.reconcileNow();
  assert.deepEqual([r!.status, r!.items.map((i) => [i.name, i.book, i.alpaca])], ["ok", [["SPY", 15, 15]]]);

  broker.held.set("TSLA", 3);
  broker.held.set("SPY", 14);
  r = await k.reconcileNow();
  assert.equal(r!.status, "mismatch");
  assert.match(item(r, "TSLA")!.note!, /no portfolio does. It has been left alone/);
  assert.match(item(r, "SPY")!.note!, /holds 1 fewer than the books/);
  assert.equal(broker.submits.length, 0);
  assert.equal(broker.held.get("TSLA"), 3);
  assert.equal((await alerts()).filter((a) => a.kind === "mismatch").length, 2);

  broker.held.delete("TSLA");
  broker.held.set("SPY", 30);
  assert.match(item(await k.reconcileNow(), "SPY")!.note!, /looks like a split/);
});

test("only a difference the fee fully explains is repaired", async () => {
  const id = await k.deploy(0, { "ETH/USD": { qty: 2, price: 1000 } });
  broker.held.set("ETHUSD", 1.99); // Short by twice the fee.
  assert.equal((await k.reconcileNow())!.status, "mismatch");
  assert.equal((await k.portfolio(id)).book.positions["ETH/USD"].qty, 2);
  broker.held.set("ETHUSD", 1.995);
  assert.equal((await k.reconcileNow())!.status, "repaired");
  near((await k.portfolio(id)).book.positions["ETH/USD"].qty, 1.995);
  assert.equal((await k.reconcileNow())!.status, "ok");
  assert.deepEqual((await k.portfolio(id)).book, await k.rebuilt(id));
});

test("cash is compared with where it started, and a looked-into difference can be accepted", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  await k.runCycle();
  fill(openOrders()[0], 50, 100);
  await k.runCycle();
  assert.equal(item(await k.reconcileNow(), "cash")?.status ?? "ok", "ok");
  assert.equal(item(await k.reconcileNow(), "cash")!.status, "ok");
  broker.cash -= 25;
  assert.match(item(await k.reconcileNow(), "cash")!.note!, /\$25\.00 less than the books/);
  await k.reconcileNow({ acceptCash: true });
  assert.equal((await k.reconcileNow())!.status, "ok");
  assert.equal((await k.portfolio(id)).book.cash, 5000);
});

test("reconciliation runs daily, hourly after a mismatch, and again after a failure", async () => {
  await k.deploy(1000);
  assert.equal((await k.runCycle()).reconciled, "ok");
  advance(12);
  assert.equal((await k.runCycle()).reconciled, undefined);
  advance(12.1);
  broker.held.set("TSLA", 1);
  assert.equal((await k.runCycle()).reconciled, "mismatch");
  advance(0.5);
  assert.equal((await k.runCycle()).reconciled, undefined);
  advance(0.6);
  broker.onGet = (p) => (p === "/v2/positions" ? new Response("oops", { status: 500 }) : undefined);
  assert.equal((await k.runCycle()).reconciled, "error");
  broker.onGet = null;
  broker.held.delete("TSLA");
  assert.equal((await k.runCycle()).reconciled, "ok");
});

test("a book that isn't the sum of its ledger is reported", async () => {
  const id = await k.deploy(1000);
  await k.db.update(k.portfolios).set({ book: { cash: 999, positions: {} } }).where(k.eq(k.portfolios.id, id));
  const r = await k.reconcileNow();
  assert.match(item(r, "test")!.note!, /isn't the sum of its ledger/);
});

test("the ledger refuses edits, deletions and repeats", async () => {
  const id = await k.deploy(0, { SPY: { qty: 1, price: 100 } });
  await assert.rejects(k.client.execute("UPDATE ledger SET qty = 5"), /append-only/);
  await assert.rejects(k.client.execute("DELETE FROM ledger"), /append-only/);
  const [{ id: _id, ...row }] = await k.ledgerOf(id);
  void _id;
  await assert.rejects(k.db.insert(k.ledger).values(row));
});

test("an alert says when the loop has stopped", async () => {
  const { alerts } = await import("@/paper/alerts");
  await k.deploy(1000);
  assert.match((await alerts())[0].message, /never finished/);
  await k.runCycle();
  assert.deepEqual(await alerts(), []);
  advance(5);
  assert.match((await alerts())[0].message, /last finished 5h ago/);
});

test("deploying freezes the strategy: later edits and deletion change nothing", async () => {
  const { deploy } = await import("@/paper/deploy");
  const metrics = { total_return_pct: 50, cagr_pct: 10 };
  const [s] = await k.db
    .insert(k.strategies)
    .values({
      name: "frozen",
      spec: { name: "frozen", universe: { symbols: ["SPY"] }, rules: [1] },
      description: [],
      backtest: { start: 1, end: 2, metrics, benchmark: { symbol: "SPY", metrics, equity: [] }, engine_version: "1.2", strategy_hash: "abc" } as never,
    })
    .returning();
  const id = await deploy(s, 5000);
  await k.db.update(k.strategies).set({ spec: { ...s.spec, rules: [2] } }).where(k.eq(k.strategies.id, s.id));
  let traded: unknown;
  engine.decide = (b) => ((traded = b.strategy.rules), bar("2026-10-05", [buy("SPY", 100)], { SPY: 100 })(b));
  await k.runCycle();
  assert.deepEqual(traded, [1]);
  await k.db.delete(k.strategies).where(k.eq(k.strategies.id, s.id));
  const p = await k.portfolio(id);
  assert.equal(p.strategyId, null);
  assert.deepEqual([p.specHash, p.engineVersion, p.expectation], ["abc", "1.2", { start: 1, end: 2, metrics, benchmark: { symbol: "SPY", metrics } }]);
  assert.equal((await k.ordersOf(id)).length, 1);
});
