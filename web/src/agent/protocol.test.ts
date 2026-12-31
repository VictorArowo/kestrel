// The protocol's promises, checked through the tools the model calls, with a stand-in engine and a
// throwaway database. Run with `npm run test:research`.

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "kestrel-protocol-"));
process.env.DATABASE_URL = `file:${path.join(dir, "test.db")}`;

const WINDOWS = { start: "2016-06-01", research_end: "2024-11-20", final_start: "2024-11-21", final_end: "2026-12-30" };
const metrics = { total_return_pct: 10, cagr_pct: 2, sharpe: 0.5, max_drawdown_pct: -5, volatility_pct: 9, trades: 40, win_rate_pct: 50, avg_trade_pct: 1, profit_factor: 1.2, exposure_pct: 60, sortino: 1, calmar: 1 };
const curve = [{ t: 0, v: 100 }, { t: 86400, v: 101 }];
const benchmark = { symbol: "SPY", equity: curve, metrics };

type Call = { path: string; query: URLSearchParams; body: Record<string, unknown> };
const calls: Call[] = [];
let engineFails = false;

const hashOf = (s: unknown) => createHash("sha256").update(JSON.stringify(s)).digest("hex");
const result = (trials: unknown) => ({
  start: 0, end: 86400, initial_cash: 100, final_equity: 101, metrics, equity: curve, benchmark, equal_weight: benchmark,
  random_selection: null, evidence: { ci95: [0, 1], luck_sharpe: 0, sharpe: 0.5, trials, excess_sharpe: 0 }, evidence_benchmark: "SPY",
  returns: { t: [], strategy: [], benchmark: [], equal_weight: [] }, trades: [], fills: [], holdings: [], warnings: [],
});

function reply(c: Call): unknown {
  const strategy = c.body.strategy as { bad?: boolean };
  switch (c.path) {
    case "/v1/reserve":
      return WINDOWS;
    case "/v1/validate":
      return { ok: true, issues: [], description: [], strategy, strategy_hash: hashOf(strategy), symbols: [] };
    case "/v1/snapshot":
      return { symbol: c.query.get("symbol"), date: c.query.get("end") };
    case "/v1/backtest":
      return { description: ["d"], warnings: [], result: result(c.body.trials) };
    case "/v1/optimize": {
      const variants = [10, 20, 30].map((p) => ({ ...strategy, period: p }));
      return {
        objective: "sharpe", period: [0, 1], combinations: 3, invalid: 0, never_traded: 0, baseline: metrics,
        folds: [], params: [{ path: "x", values: [10, 20, 30] }], surface: [],
        out_of_sample: { start: 0, end: 1, equity: curve, metrics, benchmark, equal_weight: benchmark, evidence: {}, folds: 5, folds_beating_equal_weight: 2 },
        stability: { beats_equal_weight_pct: 1, best_score: 1, median_score: 1, neighbourhood_score: 1, distinct_choices: 1 },
        suggested: { values: [20], strategy: variants[1], strategy_hash: hashOf(variants[1]), metrics },
        strategy_hashes: variants.map(hashOf),
      };
    }
    case "/v1/final-test":
      return {
        description: ["d"], warnings: [],
        result: {
          windows: {}, research: result(1), final: result(1), consistency: { folds: [], beating: 0 }, walk_forward: c.body.walk_forward,
          verdict: { outcome: "not_proven", label: "Not proven", summary: "s", checks: [{ id: "a", label: "A", passed: false, detail: "x" }], rules_version: 1 },
        },
      };
  }
  throw new Error(`unexpected ${c.path}`);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url!, "http://engine");
  let text = "";
  for await (const chunk of req) text += chunk;
  const c = { path: url.pathname, query: url.searchParams, body: text ? JSON.parse(text) : {} };
  calls.push(c);
  const fail = engineFails && c.path === "/v1/final-test";
  res.writeHead(fail ? 502 : 200, { "content-type": "application/json" });
  res.end(JSON.stringify(fail ? { error: "down" } : reply(c)));
});

// Imported after the environment is set, because both read it on load.
let runTool: typeof import("./tools").runTool;
let dbm: typeof import("@/db");

before(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  process.env.KESTREL_ENGINE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dbm = await import("@/db");
  const { migrate } = await import("drizzle-orm/libsql/migrator");
  await migrate(dbm.db, { migrationsFolder: "drizzle" });
  ({ runTool } = await import("./tools"));
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const strategy = (name: string, symbols = ["AAA", "BBB", "CCC"]) => ({ name, universe: { symbols }, rules: [] });

async function conversation() {
  const [c] = await dbm.db.insert(dbm.conversations).values({ title: "t" }).returning();
  const call = async (name: string, args: Record<string, unknown>) =>
    (await runTool(name, JSON.stringify({ ...args, ...(args.strategy ? { strategy: JSON.stringify(args.strategy) } : {}) }), { conversationId: c.id }))
      .output as Record<string, unknown>;
  return {
    id: c.id,
    call,
    backtest: (s: unknown, start = "2016-06-01", end: string | null = null) => call("run_backtest", { strategy: s, start, end }),
    tune: (s: unknown) =>
      call("optimize_strategy", { strategy: s, start: "2016-06-01", end: null, params: [{ path: "x", values: [10, 20, 30] }], objective: "sharpe" }),
    final: (s: unknown) => call("run_final_test", { strategy: s }),
    save: (s: unknown) => call("save_strategy", { strategy: s }),
  };
}

const lastCall = (path: string) => calls.filter((c) => c.path === path).at(-1)!;
const trials = (o: Record<string, unknown>) => (o.research as { trials_so_far: number }).trials_so_far;

test("no tool sees past the research period", async () => {
  const c = await conversation();
  await c.call("get_snapshots", { symbols: ["AAA"] });
  assert.equal(lastCall("/v1/snapshot").query.get("end"), WINDOWS.research_end, "even before the dates are fixed");
  for (const end of [null, "2026-12-30", "2024-11-21"]) {
    await c.backtest(strategy("a"), "2016-06-01", end);
    assert.equal(lastCall("/v1/backtest").body.end, WINDOWS.research_end);
  }
  await c.backtest(strategy("a"), "2016-06-01", "2020-01-01");
  assert.equal(lastCall("/v1/backtest").body.end, "2020-01-01");
  await c.tune(strategy("a"));
  assert.equal(lastCall("/v1/optimize").body.end, WINDOWS.research_end);
  await c.call("get_snapshots", { symbols: ["AAA"] });
  assert.equal(lastCall("/v1/snapshot").query.get("end"), WINDOWS.research_end);
  const late = await c.backtest(strategy("a"), "2025-01-01");
  assert.match(String(late.error), /locked for the final test/);
  await c.save(strategy("a"));
  assert.equal(lastCall("/v1/backtest").body.end, WINDOWS.research_end);
});

test("every variant counts once", async () => {
  const c = await conversation();
  assert.equal(trials(await c.backtest(strategy("a"))), 1);
  assert.equal(trials(await c.backtest(strategy("a"))), 1, "the same thing again isn't a new trial");
  assert.equal(trials(await c.backtest(strategy("b"))), 2);
  assert.equal(lastCall("/v1/backtest").body.trials, 2, "the engine judges luck at the new count");
  assert.equal(trials(await c.backtest(strategy("b"), "2018-01-01")), 3, "shopping for a start date is a trial");
  assert.equal(trials(await c.tune(strategy("b"))), 6, "three combinations, and b on this period was counted already");
});

test("the final test opens once, for a strategy that was researched", async () => {
  const c = await conversation();
  assert.match(String((await c.final(strategy("a"))).error), /backtest the strategy first/);
  await c.backtest(strategy("a"));
  await c.backtest(strategy("b"));
  assert.match(String((await c.final(strategy("z"))).error), /backtest exactly this strategy/);

  // Two at once: one wins.
  const both = await Promise.all([c.final(strategy("a")), c.final(strategy("a"))]);
  assert.equal(both.filter((o) => o.verdict === "Not proven").length, 1);
  assert.equal(both.filter((o) => "error" in o).length, 1);
  assert.equal(lastCall("/v1/final-test").body.trials, 2);

  assert.match(String((await c.final(strategy("a"))).error), /it stands/);
  assert.match(String((await c.final(strategy("b"))).error), /already used on another version/);
  const later = await c.backtest(strategy("c"));
  assert.match((later.research as { final_test: string }).final_test, /FINAL TEST ALREADY USED/);
  const saved = await c.save(strategy("c"));
  assert.equal(saved.verdict, null);
  assert.equal(saved.status, "Final test already used");
  assert.equal((await c.save(strategy("a"))).verdict, "Not proven");
});

test("an engine failure doesn't spend the final test", async () => {
  const c = await conversation();
  await c.backtest(strategy("a"));
  engineFails = true;
  assert.equal((await c.final(strategy("a"))).error, "down");
  engineFails = false;
  assert.equal((await c.final(strategy("a"))).verdict, "Not proven");
});

test("a tuned strategy is judged with its walk-forward result", async () => {
  const c = await conversation();
  await c.tune(strategy("a"));
  await c.final({ ...strategy("a"), period: 20 });
  assert.equal((lastCall("/v1/final-test").body.walk_forward as { folds: number }).folds, 5);

  const plain = await conversation();
  await plain.backtest(strategy("p"));
  await plain.final(strategy("p"));
  assert.equal(lastCall("/v1/final-test").body.walk_forward, null);
});

test("saving stores the verdict, whichever came first", async () => {
  const c = await conversation();
  await c.backtest(strategy("a"));
  const saved = await c.save(strategy("a"));
  assert.equal(saved.status, "Final test not run");
  await c.final(strategy("a"));
  const { eq } = await import("drizzle-orm");
  const row = await dbm.db.query.strategyResearch.findFirst({ where: eq(dbm.strategyResearch.strategyId, String(saved.strategy_id)) });
  assert.equal(row!.report.final_status, "tested");
  assert.equal(row!.report.record!.verdict.label, "Not proven");
});

test("reusing the same window elsewhere is counted, not blocked", async () => {
  const own = (name: string) => strategy(name, ["XXX", "YYY", "ZZZ", "WWW"]);
  const first = await conversation();
  await first.backtest(own("a"));
  assert.equal((await first.final(own("a"))).earlier_final_tests_on_this_window, 0);
  const second = await conversation();
  const near = strategy("b", ["XXX", "YYY", "ZZZ", "WWW", randomUUID().slice(0, 4)]);
  const seen = await second.backtest(near);
  assert.match((seen.research as { reused_window: string }).reused_window, /^1 earlier final test/);
  assert.equal((await second.final(near)).earlier_final_tests_on_this_window, 1);
  const other = await conversation();
  assert.equal((((await other.backtest(strategy("c", ["Q1", "Q2"]))).research) as { reused_window?: string }).reused_window, undefined);
});
