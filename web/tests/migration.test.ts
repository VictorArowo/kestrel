// Upgrades a database made by the first release, holding a portfolio like the one in production.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { bar, broker, day, engine, setClock, setup } from "./harness";

const LIVE = "11111111-1111-4111-8111-111111111111";
const OLD = "22222222-2222-4222-8222-222222222222";
const ms = (iso: string) => Date.parse(iso);

test("0000 with live data upgrades, and the first cycle repairs the coin fee where everyone can see it", async () => {
  const { createClient } = await import("@libsql/client");
  const c = createClient({ url: process.env.DATABASE_URL! });
  const folder = path.join(import.meta.dirname, "../drizzle");
  await c.executeMultiple(readFileSync(path.join(folder, "0000_init.sql"), "utf8"));
  const { entries } = JSON.parse(readFileSync(path.join(folder, "meta/_journal.json"), "utf8"));
  await c.execute("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)");
  await c.execute({ sql: "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('x', ?)", args: [entries[0].when] });

  const metrics = { total_return_pct: 73.6, cagr_pct: 12, sharpe: 0.6 };
  const spec = { name: "Half in Bitcoin", universe: { symbols: ["BTC/USD"] }, rules: [] };
  const backtest = { start: 1, end: 2, metrics, benchmark: { symbol: "BTC/USD", metrics, equity: [{ t: 1, v: 1 }] }, equity: [], trades: [] };
  const at = ms("2026-09-28T17:00:00Z");
  await c.execute({
    sql: "INSERT INTO strategies (id, name, spec, description, backtest, created_at, updated_at) VALUES ('s', 'Half in Bitcoin', ?, '[]', ?, ?, ?)",
    args: [JSON.stringify(spec), JSON.stringify(backtest), at, at],
  });
  const portfolio = (id: string, status: string, cash: number, book: unknown) =>
    c.execute({
      sql: "INSERT INTO portfolios (id, strategy_id, name, status, initial_cash, book, last_decided_t, created_at, updated_at) VALUES (?, 's', 'Half in Bitcoin', ?, ?, ?, ?, ?, ?)",
      args: [id, status, cash, JSON.stringify(book), day("2026-09-27"), at, at],
    });
  const order = (id: string, p: string, symbol: string, side: string, status: string, decided: string, qty: number | null, price: number | null, filled: string | null) =>
    c.execute({
      sql: "INSERT INTO orders (id, portfolio_id, symbol, side, intent, reason, decided_t, status, alpaca_order_id, notional, fill_qty, fill_price, filled_at, created_at) VALUES (?, ?, ?, ?, '{}', 'rule 1', ?, ?, ?, 500, ?, ?, ?, ?)",
      args: [id, p, symbol, side, day(decided), status, status === "pending" ? null : `alp-${id}`, qty, price, filled && ms(filled), at],
    });

  const [qty, price] = [0.005854688, 83773.58];
  await portfolio(LIVE, "active", 1000, { cash: 1000 - qty * price, positions: { "BTC/USD": { qty, entry_price: price, entry_t: day("2026-09-27"), entry_fees: 0 } } });
  await order("live-1", LIVE, "BTC/USD", "buy", "filled", "2026-09-27", qty, price, "2026-09-28T17:05:00Z");
  await c.execute({ sql: "INSERT INTO equity_snapshots VALUES (?, ?, 1000)", args: [LIVE, day("2026-09-27")] });

  // Another with a round trip in stocks, bought and part sold, and an order a crash left behind.
  await portfolio(OLD, "paused", 2000, { cash: 2000 - 1000 + 550, positions: { SPY: { qty: 5, entry_price: 100, entry_t: day("2026-09-21"), entry_fees: 0 } } });
  await order("old-1", OLD, "SPY", "buy", "filled", "2026-09-21", 10, 100, "2026-09-22T13:30:01Z");
  await order("old-2", OLD, "SPY", "sell", "filled", "2026-09-23", 5, 110, "2026-09-24T13:30:01Z");
  await order("old-3", OLD, "QQQ", "buy", "pending", "2026-09-24", null, null, null);
  c.close();

  const k = await setup(); // Runs the real migrator over the real migrations.
  const { rows } = await k.client.execute("PRAGMA foreign_key_check");
  assert.equal(rows.length, 0);

  // Nothing was lost, and the book is unchanged except for the date it was opened.
  let live = await k.portfolio(LIVE);
  assert.deepEqual(live.book, { cash: 1000 - qty * price, positions: { "BTC/USD": { qty, entry_price: price, entry_t: day("2026-09-28"), entry_fees: 0 } } });
  assert.deepEqual(live.book, await k.rebuilt(LIVE));
  assert.deepEqual((await k.portfolio(OLD)).book, await k.rebuilt(OLD));
  assert.equal((await k.portfolio(OLD)).book.positions.SPY.entry_t, day("2026-09-22"));
  assert.deepEqual(live.spec, spec);
  assert.deepEqual(live.expectation, { start: 1, end: 2, metrics, benchmark: { symbol: "BTC/USD", metrics } });
  assert.equal(live.lastDecidedT, day("2026-09-27"));
  assert.equal((await k.equityOf(LIVE)).length, 1);
  assert.deepEqual((await k.ordersOf(OLD)).map((o) => [o.clientOrderId, o.status]).sort(), [["old-1", "filled"], ["old-2", "filled"], ["old-3", "unknown"]]);

  // Alpaca as it is today: short by the fee, plus the stocks.
  setClock("2026-12-31T12:00:00Z");
  broker.held.set("BTCUSD", 0.00584005);
  broker.held.set("SPY", 5);
  broker.cash = 100_000 - qty * price - 450;
  engine.decide = bar("2026-12-30", [], { "BTC/USD": 90_000 });
  const report = await k.runCycle();
  assert.deepEqual(report.errors, []);
  assert.equal(report.reconciled, "repaired");
  assert.equal(broker.submits.length, 0);

  live = await k.portfolio(LIVE);
  assert.ok(Math.abs(live.book.positions["BTC/USD"].qty - 0.00584005) < 1e-15);
  assert.ok(Math.abs(live.book.positions["BTC/USD"].entry_fees - 0.000014638 * price) < 1e-9);
  assert.equal(live.book.cash, 1000 - qty * price);
  const adjustment = (await k.ledgerOf(LIVE)).at(-1)!;
  assert.equal(adjustment.kind, "adjustment");
  assert.equal(adjustment.orderId, "live-1");
  assert.match(adjustment.note!, /kept 0\.000014638 of the 0\.005854688 bought as its 0\.25% fee/);
  const last = await k.db.query.reconciliations.findFirst();
  assert.match(last!.items.find((i) => i.name === "BTC/USD")!.note!, /the book said 0\.005854688/);
  assert.ok(Math.abs(last!.cashBaseline! - 100_000) < 1e-6);
  assert.deepEqual((await k.ordersOf(OLD)).find((o) => o.symbol === "QQQ")!.status, "expired");

  assert.equal((await k.reconcileNow())!.status, "ok");
  assert.deepEqual(live.book, await k.rebuilt(LIVE));

  // And the whole position can now be sold, which Alpaca would have refused before.
  setClock("2027-01-01T01:00:00Z");
  broker.fillAt = { "BTC/USD": 90_000 };
  engine.decide = bar("2026-12-31", [{ symbol: "BTC/USD", type: "sell", fraction: 1, reason: "rule 2" }], { "BTC/USD": 90_000 });
  await k.runCycle();
  assert.deepEqual((await k.runCycle()).errors, []);
  assert.deepEqual((await k.portfolio(LIVE)).book.positions, {});

  // Running it again is harmless.
  const { migrate } = await import("drizzle-orm/libsql/migrator");
  await migrate(k.db, { migrationsFolder: folder });
});
