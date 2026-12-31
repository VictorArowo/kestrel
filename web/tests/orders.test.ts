import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { bar, broker, buy, day, DAY, engine, fill, type Kit, openOrders, refuse, sell, setClock, advance, setup, target } from "./harness";

let k: Kit;
beforeEach(async () => {
  k ??= await setup();
  await k.reset();
  setClock("2026-10-06T01:00:00Z"); // Tuesday; Monday 2026-10-05 is the latest bar.
  engine.decide = bar("2026-10-05", [], {});
});

const statuses = async (id: string) => (await k.ordersOf(id)).map((o) => `${o.side} ${o.symbol} ${o.status}`).sort();
const consistent = async (id: string) => assert.deepEqual((await k.portfolio(id)).book, await k.rebuilt(id));
const only = () => {
  assert.equal(broker.orders.size, 1);
  return [...broker.orders.values()][0];
};

test("a plain day: plan, send, fill, book, and decide once per bar", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  assert.deepEqual((await k.runCycle()).decided, [{ portfolio: "test", date: "2026-10-05", orders: 1 }]);
  assert.equal(only().client_order_id, `${id}-2026-10-05-buy-SPY`);
  await k.runCycle();
  assert.equal(broker.submits.length, 1);
  setClock("2026-10-06T13:31:00Z");
  fill(only(), 50, 100);
  assert.equal((await k.runCycle()).settled, 1);
  const { book } = await k.portfolio(id);
  assert.deepEqual(book, { cash: 5000, positions: { SPY: { qty: 50, entry_price: 100, entry_t: day("2026-10-06"), entry_fees: 0 } } });
  await consistent(id);
});

test("a crash after Alpaca took the order: it's found and booked, and nothing freezes", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  await k.runCycle();
  // What a kill between the request and the update leaves behind.
  await k.db.update(k.orders).set({ status: "submitting", alpacaOrderId: null });
  fill(only(), 50, 100);
  setClock("2026-10-06T14:00:00Z");
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy SPY filled"]);
  assert.equal(broker.submits.length, 1);
  assert.equal((await k.portfolio(id)).book.positions.SPY.qty, 50);
});

test("a lost reply (502 with HTML) isn't a rejection", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  broker.onSubmit = (o, accept) => {
    accept();
    return new Response("<html>502 Bad Gateway</html>", { status: 502 });
  };
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy SPY unknown"]);
  fill(only(), 50, 100);
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy SPY filled"]);
  assert.equal(broker.submits.length, 1);
  await consistent(id);
});

for (const [name, reply, after] of [
  ["503", () => refuse("service unavailable", 503), "unknown"],
  ["408", () => refuse("timeout", 408), "unknown"],
  ["200 with garbage", () => new Response("ok?"), "unknown"],
  ["200 without an id", () => new Response("{}"), "unknown"],
  ["a dropped connection", () => Promise.reject(new TypeError("fetch failed")), "unknown"],
  ["429", () => refuse("too many requests", 429), "planned"],
  ["401", () => refuse("unauthorized", 401), "planned"],
  ["a 4xx page from a proxy", () => new Response("<html>blocked</html>", { status: 403 }), "unknown"],
] as const) {
  test(`${name}: not accepted, so it's sent again under the same id`, async () => {
    const id = await k.deploy(0, { SPY: { qty: 10, price: 100 } });
    engine.decide = bar("2026-10-05", [sell("SPY")], { SPY: 90 });
    broker.onSubmit = reply;
    assert.equal((await k.runCycle()).errors.length, 1);
    assert.deepEqual(await statuses(id), [`sell SPY ${after}`]);
    broker.onSubmit = null;
    advance(0.25);
    await k.runCycle();
    assert.deepEqual(await statuses(id), ["sell SPY submitted"]);
    assert.equal(new Set(broker.submits.map((s) => s.client_order_id)).size, 1);
    fill(only(), 10, 90);
    await k.runCycle();
    assert.equal((await k.portfolio(id)).book.cash, 900);
  });
}

test("a definite refusal is final and visible", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  broker.onSubmit = () => refuse("asset is not tradable", 422);
  await k.runCycle();
  await k.runCycle();
  assert.equal(broker.submits.length, 1);
  assert.equal((await k.ordersOf(id))[0].error, "asset is not tradable");
  const { alerts } = await import("@/paper/alerts");
  assert.match((await alerts()).map((a) => a.message).join("\n"), /buy order for SPY was rejected: asset is not tradable/);
});

test("'client_order_id must be unique' means it already got through", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  await k.runCycle();
  await k.db.update(k.orders).set({ status: "unknown", alpacaOrderId: null });
  // The look-up misses it, as it might just after a timeout, so it's sent again.
  let misses = 1;
  broker.onGet = (p) => (p.includes("by_client_order_id") && misses-- > 0 ? refuse("order not found", 404) : undefined);
  const r = await k.runCycle();
  assert.deepEqual(r.errors, []);
  assert.equal(broker.submits.length, 2);
  assert.equal(broker.orders.size, 1);
  assert.deepEqual(await statuses(id), ["buy SPY submitted"]);
});

test("an order that missed its session expires with a reason, but a weekend doesn't count", async () => {
  const id = await k.deploy(10_000);
  setClock("2026-10-10T01:00:00Z"); // Friday's bar, decided on Saturday.
  engine.decide = bar("2026-10-09", [buy("SPY", 5000)], { SPY: 100 });
  broker.onSubmit = () => refuse("down", 503);
  await k.runCycle();
  setClock("2026-10-12T19:00:00Z"); // Monday, an hour before the close.
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy SPY unknown"]);
  setClock("2026-10-12T20:01:00Z");
  broker.onSubmit = null;
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy SPY expired"]);
  assert.match((await k.ordersOf(id))[0].error!, /never reached Alpaca: its time to fill ended 2026-10-12T20:00Z/);
  assert.equal(broker.orders.size, 0);
});

test("pausing stops an unsent order", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  broker.onSubmit = () => refuse("too many requests", 429);
  await k.runCycle();
  broker.onSubmit = null;
  await k.db.update(k.portfolios).set({ status: "paused" });
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy SPY expired"]);
  assert.equal(broker.orders.size, 0);
});

test("a saved plan is finished after a crash, not decided again", async () => {
  const id = await k.deploy(0, { SPY: { qty: 100, price: 100 }, QQQ: { qty: 100, price: 100 } });
  engine.decide = bar("2026-10-05", [sell("SPY", 0.5), sell("QQQ", 0.5)], { SPY: 100, QQQ: 100 });
  await k.runCycle();
  // Only SPY had been sent when it died.
  await k.db.update(k.orders).set({ status: "planned", alpacaOrderId: null, attempts: 0 }).where(k.eq(k.orders.symbol, "QQQ"));
  broker.orders.delete([...broker.orders.values()].find((o) => o.symbol === "QQQ")!.id);
  await k.runCycle();
  for (const o of openOrders()) fill(o, Number(o.qty), 100);
  await k.runCycle();
  await k.runCycle();
  const { positions } = (await k.portfolio(id)).book;
  assert.deepEqual([positions.SPY.qty, positions.QQQ.qty], [50, 50]);
});

test("a cycle that outlives its lease stops, and the fill is booked once", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  await k.runCycle();
  fill(only(), 50, 100);
  let release!: () => void;
  let waiting = false;
  broker.onGet = () => {
    if (waiting) return;
    waiting = true;
    return new Promise((ok) => (release = ok));
  };
  const slow = k.runCycle();
  while (!waiting) await new Promise((r) => setTimeout(r, 2));
  assert.equal((await k.runCycle()).skipped, "another cycle is running");
  await k.db.update(k.leases).set({ expiresAt: new Date(Date.now() - 1) });
  assert.equal((await k.runCycle()).settled, 1);
  release();
  assert.equal((await slow).settled, 0);
  const { book } = await k.portfolio(id);
  assert.deepEqual([book.cash, book.positions.SPY.qty], [5000, 50]);
  await consistent(id);
});

test("two cycles at once: one runs", async () => {
  await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  const both = await Promise.all([k.runCycle(), k.runCycle()]);
  assert.equal(both.filter((r) => r.skipped).length, 1);
  assert.equal(broker.submits.length, 1);
});

test("partial fills are booked as they come, each once, through pending_cancel", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  await k.runCycle();
  fill(only(), 20, 100, "partially_filled");
  await k.runCycle();
  await k.runCycle();
  assert.equal((await k.portfolio(id)).book.positions.SPY.qty, 20);
  fill(only(), 30, 102, "pending_cancel");
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy SPY submitted"]);
  fill(only(), 45, 104, "canceled");
  await k.runCycle();
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy SPY partial"]);
  const { book } = await k.portfolio(id);
  assert.equal(book.positions.SPY.qty, 45);
  assert.ok(Math.abs(book.cash - (10_000 - 45 * 104)) < 1e-9);
  assert.ok(Math.abs(book.positions.SPY.entry_price - 104) < 1e-9);
  assert.equal((await k.ledgerOf(id)).length, 3);
  await consistent(id);
});

test("a replaced order is followed to its replacement", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  await k.runCycle();
  const old = only();
  fill(old, 10, 100, "replaced");
  const next = { ...old, id: "replacement", client_order_id: "theirs", status: "accepted", filled_qty: "0", filled_avg_price: null, filled_at: null };
  broker.orders.set(next.id, next);
  old.replaced_by = next.id;
  await k.runCycle();
  fill(next, 30, 110);
  await k.runCycle();
  const [o] = await k.ordersOf(id);
  assert.deepEqual([o.status, o.fillQty, o.fillPrice], ["filled", 40, 107.5]);
  const { book } = await k.portfolio(id);
  assert.deepEqual([book.cash, book.positions.SPY.qty], [10_000 - 1000 - 3300, 40]);
});

test("a buy isn't sent when the sale paying for it was refused", async () => {
  const id = await k.deploy(1_000, { SPY: { qty: 100, price: 100 } });
  engine.decide = bar("2026-10-05", [sell("SPY"), buy("GLD", 900), target("QQQ", 0.5)], { SPY: 100, QQQ: 100, GLD: 100 });
  broker.onSubmit = (o) => (o.side === "sell" ? refuse("potential wash trade detected") : undefined);
  await k.runCycle();
  // GLD is covered by cash in hand, so it still goes.
  assert.deepEqual(await statuses(id), ["buy GLD submitted", "buy QQQ skipped", "sell SPY rejected"]);
  assert.match((await k.ordersOf(id)).find((o) => o.symbol === "QQQ")!.error!, /the SPY sale that pays for it was rejected/);
});

test("a buy waits while the sale paying for it is in doubt", async () => {
  const id = await k.deploy(0, { SPY: { qty: 100, price: 100 } });
  engine.decide = bar("2026-10-05", [sell("SPY"), target("QQQ", 1)], { SPY: 100, QQQ: 100 });
  broker.onSubmit = (o) => (o.side === "sell" ? refuse("down", 503) : undefined);
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy QQQ planned", "sell SPY unknown"]);
  broker.onSubmit = null;
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy QQQ submitted", "sell SPY submitted"]);
  assert.deepEqual(broker.submits.map((s) => s.symbol), ["SPY", "SPY", "QQQ"]);
});

test("a database error after Alpaca took the order leaves it to be looked up", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 5000)], { SPY: 100 });
  await k.client.execute("CREATE TRIGGER broken BEFORE UPDATE OF alpaca_order_id ON orders BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
  await k.runCycle();
  await k.client.execute("DROP TRIGGER broken");
  assert.deepEqual(await statuses(id), ["buy SPY unknown"]);
  await k.runCycle();
  assert.deepEqual(await statuses(id), ["buy SPY submitted"]);
  assert.equal(broker.submits.length, 1);
});

test("a stuck order holds up its own symbol only, equity keeps being recorded, and it raises an alert", async () => {
  const { alerts } = await import("@/paper/alerts");
  const id = await k.deploy(10_000, {}, { universe: { symbols: ["BTC/USD", "ETH/USD"] } });
  engine.decide = bar("2026-10-05", [buy("BTC/USD", 5000)], { "BTC/USD": 100, "ETH/USD": 10 });
  await k.runCycle();
  fill(only(), 20, 100, "partially_filled");
  for (const [i, iso] of ["2026-10-06", "2026-10-07", "2026-10-08"].entries()) {
    setClock(`2026-10-0${7 + i}T01:00:00Z`);
    engine.decide = bar(iso, [sell("BTC/USD"), ...(i === 0 ? [buy("ETH/USD", 1000)] : [])], { "BTC/USD": 100, "ETH/USD": 10 });
    await k.runCycle();
  }
  assert.deepEqual(await statuses(id), [
    "buy BTC/USD submitted",
    "buy ETH/USD submitted",
    "sell BTC/USD skipped",
    "sell BTC/USD skipped",
    "sell BTC/USD skipped",
  ]);
  assert.match((await k.ordersOf(id)).find((o) => o.status === "skipped")!.error!, /an earlier BTC\/USD order hasn't finished/);
  assert.equal((await k.equityOf(id)).length, 4);
  assert.ok((await alerts()).some((a) => a.kind === "stuck" && a.portfolioId === id && a.message.includes("BTC/USD")));
});

test("equity is written once per bar, from the book the decision was made on", async () => {
  const id = await k.deploy(10_000);
  engine.decide = bar("2026-10-05", [buy("SPY", 10_000)], { SPY: 100 });
  await k.runCycle();
  fill(only(), 9950 / 110, 110);
  engine.decide = bar("2026-10-05", [], { SPY: 100 });
  await k.runCycle();
  assert.deepEqual((await k.equityOf(id)).map((e) => e.equity), [10_000]);
  setClock("2026-10-07T01:00:00Z");
  engine.decide = bar("2026-10-06", [], { SPY: 110 });
  await k.runCycle();
  assert.deepEqual((await k.equityOf(id)).map((e) => [(e.t - day("2026-10-05")) / DAY, Math.round(e.equity)]), [[0, 10_000], [1, 10_000]]);
});

test("the engine is told when we last decided, and a late bar is waited for, then reported", async () => {
  const id = await k.deploy(10_000);
  const asked: unknown[] = [];
  const answer = (iso: string, stale: string[]) => {
    const reply = bar(iso, [buy("SPY", 1000)], { SPY: 100 }, { stale });
    engine.decide = (b) => (asked.push(b.last_decided_t), reply(b));
  };
  answer("2026-10-05", []);
  await k.runCycle();
  setClock("2026-10-07T01:00:00Z");
  answer("2026-10-06", ["QQQ"]);
  const early = await k.runCycle();
  assert.deepEqual(early.decided, []);
  assert.match(early.notes.join(), /latest bar is missing for QQQ/);
  advance(1.5);
  assert.equal((await k.runCycle()).decided.length, 1);
  // null, not missing: a first decision, which a monthly rule acts on as a backtest's first bar does.
  assert.deepEqual(asked, [null, day("2026-10-05"), day("2026-10-05")]);
  assert.equal((await k.portfolio(id)).lastDecidedT, day("2026-10-06"));
});
