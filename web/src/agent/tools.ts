// The agent's tools. Each returns a compact `output` for the model and a fuller `card` for the
// UI, so equity curves and trade lists never cost the model tokens.

import type { FunctionTool } from "openai/resources/responses/responses";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db, strategies, strategyResearch } from "@/db";
import { yearlyReturns } from "@/lib/returns";
import {
  type BacktestResponse,
  type BacktestResult,
  type Metrics,
  type StrategySpec,
  EngineError,
  engine,
  summarize,
} from "@/lib/engine";
import { type ResearchReport, type ResearchState, standing } from "@/lib/research";
import {
  ProtocolError,
  clampPeriod,
  findIdea,
  openIdea,
  recordSearch,
  recordTrials,
  reportOn,
  runFinalTest,
  stateOf,
  trialsIncluding,
  visibleUntil,
} from "./protocol";

export type ToolContext = { conversationId: string };

export type ToolResult = {
  /** Sent back to the model as the function call output. */
  output: unknown;
  /** Stored for the UI. */
  card: unknown;
  /** End the agent's turn after this call (the user needs to respond). */
  stop?: boolean;
};

type Tool<S extends z.ZodType> = {
  definition: FunctionTool;
  schema: S;
  run: (args: z.infer<S>, ctx: ToolContext) => Promise<ToolResult>;
};

function tool<S extends z.ZodType>(t: Tool<S>): Tool<S> {
  return t;
}

const strategyParam = {
  type: "string",
  description: "The strategy document as a JSON string.",
} as const;

const dateParam = (what: string) => ({ type: "string", description: `${what}, YYYY-MM-DD.` }) as const;

function parseStrategy(json: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(json) };
  } catch (e) {
    return { ok: false, error: `the strategy isn't valid JSON: ${(e as Error).message}` };
  }
}

function failure(e: unknown): ToolResult {
  if (e instanceof EngineError) {
    const output = { error: e.message, issues: e.issues.length ? e.issues : undefined };
    return { output, card: output };
  }
  if (e instanceof ProtocolError) {
    const output = { error: e.message };
    return { output, card: output };
  }
  throw e;
}

/** Validates a strategy and returns the engine's canonical copy and its hash. */
async function check(value: unknown): Promise<{ spec: StrategySpec; hash: string }> {
  const r = await engine.validate(value);
  if (!r.ok || !r.strategy || !r.strategy_hash) {
    throw new EngineError("the strategy has errors", 422, r.issues.filter((i) => i.severity === "error"));
  }
  return { spec: r.strategy, hash: r.strategy_hash };
}

const r2 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);

function compactMetrics(m: Metrics) {
  return {
    return_pct: r2(m.total_return_pct),
    cagr_pct: r2(m.cagr_pct),
    sharpe: r2(m.sharpe),
    max_drawdown_pct: r2(m.max_drawdown_pct),
    volatility_pct: r2(m.volatility_pct),
    trades: m.trades,
    win_rate_pct: r2(m.win_rate_pct),
    avg_trade_pct: r2(m.avg_trade_pct),
    profit_factor: r2(m.profit_factor),
    exposure_pct: r2(m.exposure_pct),
    still_open: m.open_positions,
    open_pnl: r2(m.open_pnl),
  };
}

/** Both benchmarks and what the numbers can and can't support, for the model. */
function comparison(r: BacktestResult) {
  const e = r.evidence;
  const line = (m: Metrics) => ({ return_pct: r2(m.total_return_pct), cagr_pct: r2(m.cagr_pct), sharpe: r2(m.sharpe), max_drawdown_pct: r2(m.max_drawdown_pct) });
  return {
    benchmarks: {
      ...(r.benchmark ? { [r.benchmark.symbol]: line(r.benchmark.metrics) } : {}),
      equal_weight_of_its_own_symbols: line(r.equal_weight.metrics),
    },
    evidence: {
      sharpe_95pct_range: [r2(e.ci95[0]), r2(e.ci95[1])],
      harder_benchmark: r.evidence_benchmark,
      sharpe_of_lead_over_it: r2(e.excess_sharpe),
      sharpe_luck_alone_would_show: r2(e.luck_sharpe),
    },
    random_selection: r.random_selection && {
      beat_pct_of_random_picks: r2(r.random_selection.beats_pct),
      median_random_return_pct: r2(r.random_selection.median_return_pct),
    },
  };
}

function researchNote(s: ResearchState) {
  const w = s.windows;
  const locked = `${w.final_start} to ${w.final_end}`;
  return {
    period_allowed: `up to ${w.research_end}`,
    trials_so_far: s.trials,
    final_test:
      s.final_status === "locked"
        ? `locked (${locked}); run_final_test opens it once, for one strategy`
        : s.final_status === "tested"
          ? "this strategy has had its final test"
          : "FINAL TEST ALREADY USED on another version. This version can't be tested on unseen data; say so whenever you report it.",
    ...(s.earlier_final_tests
      ? { reused_window: `${s.earlier_final_tests} earlier final test(s) in other conversations used much the same symbols and dates, so this window isn't fully unseen` }
      : {}),
  };
}

function verdictOutput(report: ResearchReport) {
  const { record } = report;
  if (!record) return { verdict: null, status: standing(report) };
  return {
    verdict: record.verdict.label,
    summary: record.verdict.summary,
    checks: record.verdict.checks.map((c) => ({ check: c.label, result: c.passed ? "pass" : "fail", detail: c.detail })),
    trials: record.trials,
    earlier_final_tests_on_this_window: record.earlier_final_tests,
  };
}

export function isoDate(t: number) {
  return new Date(t * 1000).toISOString().slice(0, 10);
}

function backtestOutput(r: BacktestResponse, state: ResearchState) {
  const res = r.result;
  const strat = yearlyReturns(res.equity);
  const bench = res.benchmark ? yearlyReturns(res.benchmark.equity) : new Map<number, number>();
  const own = yearlyReturns(res.equal_weight.equity);
  return {
    period: `${isoDate(res.start)} to ${isoDate(res.end)}`,
    research: researchNote(state),
    rules: r.description,
    metrics: compactMetrics(res.metrics),
    ...comparison(res),
    yearly: [...strat].map(([year, v]) => ({
      year,
      strategy_pct: r2(v),
      market_pct: r2(bench.get(year)),
      equal_weight_pct: r2(own.get(year)),
    })),
    open_positions: res.holdings.map((h) => h.symbol),
    warnings: [...res.warnings, ...r.warnings.map((w) => `${w.path}: ${w.message}`)],
  };
}

export const tools = {
  search_symbols: tool({
    definition: {
      type: "function",
      name: "search_symbols",
      description:
        "Search the symbol catalog by ticker, company name or sector (e.g. 'semiconductor', 'energy', 'bitcoin'). Returns well-known US stocks, ETFs and crypto pairs.",
      strict: true,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Ticker, name or sector. Empty lists everything." },
          kind: { type: "string", enum: ["stock", "etf", "crypto", "any"] },
        },
        required: ["query", "kind"],
        additionalProperties: false,
      },
    },
    schema: z.object({ query: z.string(), kind: z.enum(["stock", "etf", "crypto", "any"]) }),
    async run({ query, kind }) {
      try {
        const symbols = await engine.symbols(query, kind === "any" ? undefined : kind);
        return { output: symbols.map((s) => `${s.symbol} ${s.name} (${s.kind}, ${s.sector})`), card: { query, symbols } };
      } catch (e) {
        return failure(e);
      }
    },
  }),

  get_snapshots: tool({
    definition: {
      type: "function",
      name: "get_snapshots",
      description:
        "Market conditions for up to 10 symbols at the end of the research period: close, 1m/3m/6m/1y returns, SMA 50/200, RSI(14), 20-day volatility, 52-week range. Later dates are locked for the final test, so these aren't today's.",
      strict: true,
      parameters: {
        type: "object",
        properties: { symbols: { type: "array", items: { type: "string" }, description: "Up to 10 symbols." } },
        required: ["symbols"],
        additionalProperties: false,
      },
    },
    schema: z.object({ symbols: z.array(z.string()).min(1).max(10) }),
    async run({ symbols }, ctx) {
      let asOf: string;
      try {
        asOf = await visibleUntil(ctx.conversationId);
      } catch (e) {
        return failure(e);
      }
      const results = await Promise.all(
        symbols.map((s) =>
          engine.snapshot(s, asOf).catch((e) => ({ symbol: s, error: e instanceof EngineError ? e.message : String(e) })),
        ),
      );
      const output = results.map((r) =>
        "error" in r
          ? r
          : Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "number" ? r2(v) : v])),
      );
      return { output: { as_of: asOf, snapshots: output }, card: { asOf, snapshots: results } };
    },
  }),

  propose_plan: tool({
    definition: {
      type: "function",
      name: "propose_plan",
      description:
        "Show the user your plan for a new strategy and wait for their approval. Your turn ends after this call; continue when they reply.",
      strict: true,
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string", description: "One or two sentences on the strategy you intend to build." },
          steps: { type: "array", items: { type: "string" }, description: "3-6 short steps." },
        },
        required: ["summary", "steps"],
        additionalProperties: false,
      },
    },
    schema: z.object({ summary: z.string(), steps: z.array(z.string()) }),
    async run(args) {
      return { output: "The plan is shown to the user. Wait for their reply.", card: args, stop: true };
    },
  }),

  validate_strategy: tool({
    definition: {
      type: "function",
      name: "validate_strategy",
      description: "Check a strategy document and get it back in plain English, with any errors and their paths.",
      strict: true,
      parameters: {
        type: "object",
        properties: { strategy: strategyParam },
        required: ["strategy"],
        additionalProperties: false,
      },
    },
    schema: z.object({ strategy: z.string() }),
    async run({ strategy }) {
      const parsed = parseStrategy(strategy);
      if (!parsed.ok) return { output: { error: parsed.error }, card: { error: parsed.error } };
      try {
        const r = await engine.validate(parsed.value);
        const output = { ok: r.ok, rules: r.description, issues: r.issues };
        return { output, card: output };
      } catch (e) {
        return failure(e);
      }
    },
  }),

  run_backtest: tool({
    definition: {
      type: "function",
      name: "run_backtest",
      description:
        "Backtest a strategy on the research period: decisions after each close, fills at the next open with slippage and fees. The first call fixes the idea's dates and locks the last part of the span for the final test; later periods are cut off before it. Every new variant or period counts as a trial. Returns metrics, both benchmarks, the uncertainty and yearly returns.",
      strict: true,
      parameters: {
        type: "object",
        properties: {
          strategy: strategyParam,
          start: dateParam("First day"),
          end: { type: ["string", "null"], description: "Last day, YYYY-MM-DD, or null for the latest data." },
        },
        required: ["strategy", "start", "end"],
        additionalProperties: false,
      },
    },
    schema: z.object({ strategy: z.string(), start: z.string(), end: z.string().nullable() }),
    async run({ strategy, start, end }, ctx) {
      const parsed = parseStrategy(strategy);
      if (!parsed.ok) return { output: { error: parsed.error }, card: { error: parsed.error } };
      try {
        const { spec, hash } = await check(parsed.value);
        const idea = await openIdea(ctx.conversationId, spec.universe.symbols, start, end);
        const period = clampPeriod(idea, start, end);
        const r = await engine.backtest(spec, period.start, period.end, await trialsIncluding(idea.id, hash, period));
        const trials = await recordTrials(idea.id, "backtest", [hash], period);
        const state = await stateOf(idea, hash, trials);
        return { output: backtestOutput(r, state), card: { strategy: spec, backtest: summarize(r), research: state } };
      } catch (e) {
        return failure(e);
      }
    },
  }),

  optimize_strategy: tool({
    definition: {
      type: "function",
      name: "optimize_strategy",
      description:
        "Tune 1-3 parameters by rolling walk-forward inside the research period: each fold picks parameters on the past and is scored on the stretch after it. Returns the stitched out-of-sample result (judge by this), what each fold chose, and how stable the grid is. Every combination counts as a trial, so use small grids. Max 500 combinations.",
      strict: true,
      parameters: {
        type: "object",
        properties: {
          strategy: strategyParam,
          start: dateParam("First day"),
          end: { type: ["string", "null"], description: "Last day, YYYY-MM-DD, or null for the latest data." },
          params: {
            type: "array",
            description: "Parameters to vary.",
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "Path into the strategy, e.g. rules[0].when.lt[1]." },
                values: { type: "array", items: { type: "number" } },
              },
              required: ["path", "values"],
              additionalProperties: false,
            },
          },
          objective: { type: "string", enum: ["sharpe", "return", "calmar"] },
        },
        required: ["strategy", "start", "end", "params", "objective"],
        additionalProperties: false,
      },
    },
    schema: z.object({
      strategy: z.string(),
      start: z.string(),
      end: z.string().nullable(),
      params: z.array(z.object({ path: z.string(), values: z.array(z.number()) })).min(1).max(3),
      objective: z.enum(["sharpe", "return", "calmar"]),
    }),
    async run({ strategy, start, end, params, objective }, ctx) {
      const parsed = parseStrategy(strategy);
      if (!parsed.ok) return { output: { error: parsed.error }, card: { error: parsed.error } };
      try {
        const { spec, hash } = await check(parsed.value);
        const idea = await openIdea(ctx.conversationId, spec.universe.symbols, start, end);
        const period = clampPeriod(idea, start, end);
        const r = await engine.optimize({ strategy: spec, ...period, params, objective });
        const trials = await recordTrials(idea.id, "optimize", [hash, ...r.strategy_hashes], period);
        const search = await recordSearch(idea.id, r);
        const state = await stateOf(idea, r.suggested.strategy_hash, trials);
        const named = (values: unknown[]) => Object.fromEntries(r.params.map((p, i) => [p.path, values[i]]));
        const o = r.out_of_sample;
        const line = (m: Metrics) => ({ return_pct: r2(m.total_return_pct), sharpe: r2(m.sharpe), max_drawdown_pct: r2(m.max_drawdown_pct) });
        const output = {
          objective,
          research: researchNote(state),
          combinations: r.combinations,
          invalid: r.invalid,
          never_traded: r.never_traded,
          out_of_sample: {
            period: `${isoDate(o.start)} to ${isoDate(o.end)}`,
            retuned_each_fold: line(o.metrics),
            equal_weight: line(o.equal_weight.metrics),
            ...(o.benchmark ? { [o.benchmark.symbol]: line(o.benchmark.metrics) } : {}),
            folds_beating_equal_weight: `${o.folds_beating_equal_weight} of ${o.folds}`,
          },
          folds: r.folds.map((f) => ({
            tested_on: `${isoDate(f.test[0])} to ${isoDate(f.test[1])}`,
            chose: named(f.values),
            return_pct: r2(f.test_return_pct),
            equal_weight_pct: r2(f.equal_weight_return_pct),
          })),
          stability: {
            pct_of_grid_beating_equal_weight: r2(r.stability.beats_equal_weight_pct),
            best_score: r2(r.stability.best_score),
            median_score: r2(r.stability.median_score),
            different_choices_across_folds: r.stability.distinct_choices,
          },
          suggested: {
            values: named(r.suggested.values),
            why: "the middle of the best-scoring region, not the single best score",
            in_sample_metrics: line(r.suggested.metrics),
          },
          as_written_in_sample: line(r.baseline),
        };
        return { output, card: { search, research: state } };
      } catch (e) {
        return failure(e);
      }
    },
  }),

  run_final_test: tool({
    definition: {
      type: "function",
      name: "run_final_test",
      description:
        "Open the locked final window, once per conversation, for one strategy you have already backtested. Returns the verdict, worked out by fixed rules. The result is permanent and there is no second try, so call it only when research is finished.",
      strict: true,
      parameters: {
        type: "object",
        properties: { strategy: strategyParam },
        required: ["strategy"],
        additionalProperties: false,
      },
    },
    schema: z.object({ strategy: z.string() }),
    async run({ strategy }, ctx) {
      const parsed = parseStrategy(strategy);
      if (!parsed.ok) return { output: { error: parsed.error }, card: { error: parsed.error } };
      try {
        const { spec, hash } = await check(parsed.value);
        const idea = await findIdea(ctx.conversationId);
        if (!idea) throw new ProtocolError("backtest the strategy first; the first backtest fixes the final test's dates");
        const report = await runFinalTest(idea, spec, hash);
        const f = report.record!.final;
        const output = {
          ...verdictOutput(report),
          final_period: `${isoDate(f.start)} to ${isoDate(f.end)}`,
          final_metrics: compactMetrics(f.metrics),
          instruction: "Report the verdict word for word, with the checks that failed. Don't soften or upgrade it.",
        };
        return { output, card: { name: spec.name, report } };
      } catch (e) {
        return failure(e);
      }
    },
  }),

  save_strategy: tool({
    definition: {
      type: "function",
      name: "save_strategy",
      description:
        "Save a strategy with its research backtest, its final test if it took one, and the verdict, so the user gets a strategy page and can paper trade it. Returns the strategy id.",
      strict: true,
      parameters: {
        type: "object",
        properties: { strategy: strategyParam },
        required: ["strategy"],
        additionalProperties: false,
      },
    },
    schema: z.object({ strategy: z.string() }),
    async run({ strategy }, ctx) {
      const parsed = parseStrategy(strategy);
      if (!parsed.ok) return { output: { error: parsed.error }, card: { error: parsed.error } };
      try {
        const { spec, hash } = await check(parsed.value);
        const idea = await findIdea(ctx.conversationId);
        if (!idea) throw new ProtocolError("backtest the strategy before saving it");
        const period = { start: idea.start, end: idea.researchEnd };
        // What's saved is the research period only. The final test is stored beside it, and the
        // two are never added together.
        const r = await engine.backtest(spec, period.start, period.end, await trialsIncluding(idea.id, hash, period));
        await recordTrials(idea.id, "backtest", [hash], period);
        const report = await reportOn(idea, hash);
        const id = await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(strategies)
            .values({
              conversationId: ctx.conversationId,
              name: spec.name,
              spec,
              description: r.description,
              backtest: summarize(r),
            })
            .returning({ id: strategies.id });
          await tx.insert(strategyResearch).values({ strategyId: row.id, ideaId: idea.id, strategyHash: hash, report });
          return row.id;
        });
        return {
          output: { strategy_id: id, url: `/strategies/${id}`, research_metrics: compactMetrics(r.result.metrics), ...verdictOutput(report) },
          card: { strategyId: id, name: spec.name, standing: standing(report), metrics: r.result.metrics, final: report.record?.final.metrics ?? null },
        };
      } catch (e) {
        return failure(e);
      }
    },
  }),

  propose_deployment: tool({
    definition: {
      type: "function",
      name: "propose_deployment",
      description:
        "Offer to paper trade a saved strategy. Shows the user a Deploy button; only they can deploy. Use once per strategy.",
      strict: true,
      parameters: {
        type: "object",
        properties: {
          strategy_id: { type: "string" },
          initial_cash: { type: "number", description: "Paper dollars to start with, e.g. 25000." },
          note: { type: "string", description: "One sentence on what to watch for once it's live." },
        },
        required: ["strategy_id", "initial_cash", "note"],
        additionalProperties: false,
      },
    },
    schema: z.object({ strategy_id: z.string().uuid(), initial_cash: z.number().positive(), note: z.string() }),
    async run({ strategy_id, initial_cash, note }) {
      const s = await db.query.strategies.findFirst({ where: eq(strategies.id, strategy_id) });
      if (!s) {
        const output = { error: `no saved strategy with id ${strategy_id}; call save_strategy first` };
        return { output, card: output };
      }
      const research = await db.query.strategyResearch.findFirst({ where: eq(strategyResearch.strategyId, s.id) });
      return {
        output: "The user sees a Deploy button. They decide; don't ask again unless they bring it up.",
        card: { strategyId: s.id, name: s.name, initialCash: initial_cash, note, standing: standing(research?.report) },
      };
    },
  }),
};

export type ToolName = keyof typeof tools;

export const toolDefinitions: FunctionTool[] = Object.values(tools).map((t) => t.definition);

export async function runTool(name: string, rawArgs: string, ctx: ToolContext): Promise<ToolResult> {
  const t = tools[name as ToolName] as Tool<z.ZodType> | undefined;
  if (!t) {
    const output = { error: `unknown tool ${name}` };
    return { output, card: output };
  }
  let json: unknown;
  try {
    json = JSON.parse(rawArgs);
  } catch {
    const output = { error: "the arguments weren't valid JSON", arguments: rawArgs };
    return { output, card: output };
  }
  const args = t.schema.safeParse(json);
  if (!args.success) {
    const output = { error: "invalid arguments", issues: args.error.issues };
    return { output, card: output };
  }
  return t.run(args.data, ctx);
}
