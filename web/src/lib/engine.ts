// Typed client for the Rust engine's HTTP API. The types mirror crates/core.

const ENGINE_URL = process.env.KESTREL_ENGINE_URL ?? `http://127.0.0.1:${process.env.KESTREL_ENGINE_PORT ?? 7070}`;

/** A strategy document. The engine owns the grammar; see crates/core/src/strategy.rs. */
export type StrategySpec = {
  name: string;
  description?: string;
  universe: { symbols: string[] };
  rules: unknown[];
  risk?: { max_positions?: number; stop_loss_pct?: number; take_profit_pct?: number };
};

export type Issue = { path: string; message: string; severity: "error" | "warning" };

export type Metrics = {
  total_return_pct: number;
  cagr_pct: number;
  sharpe: number;
  sortino: number;
  max_drawdown_pct: number;
  volatility_pct: number;
  calmar: number;
  trades: number;
  win_rate_pct: number | null;
  avg_trade_pct: number | null;
  profit_factor: number | null;
  exposure_pct: number;
  /** Missing on results from before trades were counted as round trips. */
  open_positions?: number;
  open_pnl?: number;
};

export type Point = { t: number; v: number };

export type Trade = {
  symbol: string;
  entry_t: number;
  entry_price: number;
  exit_t: number;
  exit_price: number;
  qty: number;
  pnl: number;
  return_pct: number;
  days_held: number;
  exit_reason: string;
  /** How many sells it took to close. */
  exits?: number;
};

export type Fill = {
  t: number;
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  price: number;
  fee: number;
  reason: string;
};

export type Holding = {
  symbol: string;
  qty: number;
  entry_price: number;
  entry_t: number;
  price: number;
  value: number;
  return_pct: number;
  pnl?: number;
  realised_pnl?: number;
};

export type Benchmark = { symbol: string; equity: Point[]; metrics: Metrics };

/** How much a return series proves. See crates/core/src/evidence.rs. */
export type Evidence = {
  observations: number;
  sharpe: number;
  sharpe_se: number;
  ci95: [number, number];
  trials: number;
  /** The best Sharpe to expect from this many tries with no skill. */
  luck_sharpe: number;
  excess_sharpe: number | null;
  excess_sharpe_se: number | null;
  prob_beats_benchmark: number | null;
};

export type RandomSelection = { runs: number; beats_pct: number; median_return_pct: number; p95_return_pct: number };

export type DailyReturns = { t: number[]; strategy: number[]; benchmark: number[] | null; equal_weight: number[] };

export type BacktestConfig = {
  start: number;
  end: number;
  initial_cash: number;
  slippage_bps: number;
  stock_fee_bps: number;
  crypto_fee_bps: number;
  benchmark: string | null;
  delist_haircut_pct: number;
  trials: number;
  random_runs: number;
};

export type BacktestResult = {
  start: number;
  end: number;
  initial_cash: number;
  final_equity: number;
  metrics: Metrics;
  equity: Point[];
  /** The market: SPY, or Bitcoin for crypto. */
  benchmark: Benchmark | null;
  /** The strategy's own symbols in equal weights. */
  equal_weight: Benchmark;
  random_selection: RandomSelection | null;
  evidence: Evidence;
  evidence_benchmark: string;
  returns: DailyReturns;
  trades: Trade[];
  fills: Fill[];
  holdings: Holding[];
  warnings: string[];
  strategy_hash: string;
  engine_version: string;
  data_hash: string;
  config: BacktestConfig;
};

export type BacktestResponse = { description: string[]; warnings: Issue[]; result: BacktestResult };

export type ValidateResponse = {
  ok: boolean;
  issues: Issue[];
  description: string[];
  strategy: StrategySpec | null;
  strategy_hash: string | null;
  symbols: string[];
};

export type Fold = {
  train: [number, number];
  test: [number, number];
  values: unknown[];
  train_score: number;
  test_return_pct: number;
  test_sharpe: number;
  equal_weight_return_pct: number;
  benchmark_return_pct: number | null;
  beat_equal_weight: boolean;
};

/** One combination over the whole research period. Null scores never traded or weren't valid. */
export type Cell = {
  values: unknown[];
  score: number | null;
  sharpe: number | null;
  return_pct: number | null;
  max_drawdown_pct: number | null;
  trades: number;
};

export type OutOfSample = {
  start: number;
  end: number;
  equity: Point[];
  metrics: Metrics;
  benchmark: Benchmark | null;
  equal_weight: Benchmark;
  evidence: Evidence;
  folds: number;
  folds_beating_equal_weight: number;
};

export type OptimizeResponse = {
  objective: "sharpe" | "return" | "calmar";
  period: [number, number];
  combinations: number;
  invalid: number;
  never_traded: number;
  baseline: Metrics;
  folds: Fold[];
  out_of_sample: OutOfSample;
  /** Each parameter's values in ascending order. `values` elsewhere follow this order. */
  params: { path: string; values: unknown[] }[];
  /** Every combination, the first parameter varying fastest. */
  surface: Cell[];
  stability: {
    beats_equal_weight_pct: number;
    best_score: number;
    median_score: number;
    neighbourhood_score: number;
    distinct_choices: number;
  };
  suggested: { values: unknown[]; strategy: StrategySpec; strategy_hash: string; metrics: Metrics };
  strategy_hashes: string[];
};

export type WalkForwardSummary = {
  folds: number;
  folds_beating_equal_weight: number;
  return_pct: number;
  sharpe: number;
  equal_weight_return_pct: number;
  equal_weight_sharpe: number;
};

/** Dates as YYYY-MM-DD. */
export type Windows = { start: string; research_end: string; final_start: string; final_end: string };

export type VerdictOutcome = "worth_pursuing" | "not_proven" | "not_worth_pursuing";

export type Verdict = {
  outcome: VerdictOutcome;
  label: string;
  summary: string;
  checks: { id: string; label: string; passed: boolean; detail: string }[];
  rules_version: number;
};

export type Consistency = {
  folds: { start: number; end: number; return_pct: number; equal_weight_return_pct: number; beat: boolean }[];
  beating: number;
};

export type FinalTestResponse = {
  description: string[];
  warnings: Issue[];
  result: {
    windows: { start: number; research_end: number; final_start: number; final_end: number };
    research: BacktestResult;
    final: BacktestResult;
    consistency: Consistency;
    walk_forward: WalkForwardSummary | null;
    verdict: Verdict;
  };
};

export type CorporateAction = {
  symbol: string;
  kind: "split" | "dividend";
  /** Ex-date, YYYY-MM-DD. */
  date: string;
  /** New shares per old share. */
  ratio?: number;
  cash_per_share?: number;
};

export type ClaimSummary = { total_return_pct: number; cagr_pct: number; sharpe: number; max_drawdown_pct: number };

export type ClaimOutcome = {
  outcome: "held_up" | "cant_tell" | "fell_short";
  start: number;
  end: number;
  strategy: ClaimSummary;
  benchmark: ClaimSummary;
  /** Yearly return beyond what its exposure to the benchmark explains. */
  alpha_pct: number;
  alpha_ci95: [number, number];
  beta: number;
  p_value: number;
  fills: number;
  cash_pct: number;
};

export type ClaimResponse = {
  description: string[];
  result: ClaimOutcome;
  /** Growth of 1. */
  curves: { strategy: Point[]; benchmark: Point[] };
};

export type SymbolInfo = { symbol: string; name: string; kind: "stock" | "etf" | "crypto"; sector: string };

export type Snapshot = {
  symbol: string;
  name: string | null;
  sector: string | null;
  date: string;
  close: number;
  return_1m_pct: number | null;
  return_3m_pct: number | null;
  return_6m_pct: number | null;
  return_1y_pct: number | null;
  sma_50: number | null;
  sma_200: number | null;
  rsi_14: number | null;
  volatility_20d_pct: number | null;
  high_52w: number;
  low_52w: number;
};

export type Position = { qty: number; entry_price: number; entry_t: number; entry_fees: number };
export type Book = { cash: number; positions: Record<string, Position> };

export type EngineOrder = {
  symbol: string;
  reason: string;
  rule?: number;
  /** The dollars the rule asked for, when cash didn't stretch to all of it. */
  clipped_from?: number;
} & (
  | { type: "buy"; dollars: number }
  | { type: "sell"; fraction: number }
  | { type: "target"; weight: number }
);

type AddedWithTheFinalTest =
  | "equal_weight"
  | "random_selection"
  | "evidence"
  | "evidence_benchmark"
  | "strategy_hash"
  | "engine_version"
  | "data_hash"
  | "config";

/**
 * What we keep of a backtest alongside a saved strategy. Strategies saved before the locked final
 * test existed lack the optional fields.
 */
export type BacktestSummary = Omit<BacktestResult, "fills" | "returns" | AddedWithTheFinalTest> &
  Partial<Pick<BacktestResult, AddedWithTheFinalTest>> & { description: string[] };

export class EngineError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly issues: Issue[] = [],
  ) {
    super(message);
  }
}

async function call<T>(
  path: string,
  init?: { body?: unknown; query?: Record<string, string>; timeoutMs?: number },
): Promise<T> {
  const url = new URL(path, ENGINE_URL);
  for (const [k, v] of Object.entries(init?.query ?? {})) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      method: init?.body === undefined ? "GET" : "POST",
      headers: {
        ...(init?.body === undefined ? {} : { "content-type": "application/json" }),
        ...(process.env.KESTREL_ENGINE_TOKEN ? { authorization: `Bearer ${process.env.KESTREL_ENGINE_TOKEN}` } : {}),
      },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      cache: "no-store",
      signal: init?.timeoutMs ? AbortSignal.timeout(init.timeoutMs) : undefined,
    });
  } catch (e) {
    if ((e as Error).name === "TimeoutError") throw new EngineError(`the engine took longer than ${init!.timeoutMs! / 1000}s`, 504);
    throw new EngineError(`the engine isn't reachable at ${ENGINE_URL}; is \`kestrel serve\` running?`, 503);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new EngineError(body.error ?? `engine returned ${res.status}`, res.status, body.issues ?? []);
  return body as T;
}

export const engine = {
  symbols: (q: string, kind?: string, limit?: number) =>
    call<{ symbols: SymbolInfo[] }>("/v1/symbols", {
      query: { q, ...(kind ? { kind } : {}), ...(limit ? { limit: String(limit) } : {}) },
      timeoutMs: 10_000,
    }).then((r) => r.symbols),
  /** Tests rules as they stand against holding the same symbols. `tries` counts versions looked at. */
  claim: (strategy: unknown, start: string, tries: number) =>
    call<ClaimResponse>("/v1/claim", { body: { strategy, start, tries }, timeoutMs: 30_000 }),
  /** Conditions as of `end`, by default the last completed day. */
  snapshot: (symbol: string, end?: string) => call<Snapshot>("/v1/snapshot", { query: { symbol, ...(end ? { end } : {}) } }),
  /** Splits a span into a research period and a window kept for the final test. */
  reserve: (start: string, end?: string | null) => call<Windows>("/v1/reserve", { query: { start, ...(end ? { end } : {}) } }),
  /** Splits and dividends by ex-date, both ends included. */
  actions: (symbols: string[], start: string, end?: string) =>
    call<{ actions: CorporateAction[] }>("/v1/actions", {
      query: { symbols: symbols.join(","), start, ...(end ? { end } : {}) },
      timeoutMs: 30_000,
    }).then((r) => r.actions),
  validate: (strategy: unknown) => call<ValidateResponse>("/v1/validate", { body: { strategy } }),
  backtest: (strategy: unknown, start: string, end?: string | null, trials?: number) =>
    call<BacktestResponse>("/v1/backtest", { body: { strategy, start, end: end ?? undefined, trials } }),
  finalTest: (body: Windows & { strategy: unknown; trials: number; walk_forward: WalkForwardSummary | null }) =>
    call<FinalTestResponse>("/v1/final-test", { body }),
  optimize: (body: {
    strategy: unknown;
    start: string;
    end?: string | null;
    params: { path: string; values: unknown[] }[];
    objective?: string;
    folds?: number;
  }) => call<OptimizeResponse>("/v1/optimize", { body: { ...body, end: body.end ?? undefined } }),
  /**
   * What the strategy wants after the latest close. `lastDecidedT` is the bar it last decided on,
   * null if it never has; leaving it out assumes the previous bar, so a missed day skips schedules.
   */
  decide: (strategy: unknown, book: Book, opts: { asOf?: string; lastDecidedT?: number | null } = {}) =>
    call<DecideResponse>("/v1/decide", {
      body: { strategy, book, as_of: opts.asOf, last_decided_t: opts.lastDecidedT },
      timeoutMs: 60_000,
    }),
  bars: (symbol: string, start: string) =>
    call<{ bars: { t: number; c: number }[] }>("/v1/bars", { query: { symbol, start }, timeoutMs: 5_000 }).then((r) => r.bars),
};

export type DecideResponse = {
  /** The bar date decided on. */
  t: number;
  date: string;
  prev_t: number | null;
  orders: EngineOrder[];
  /** The book marked at that bar's closes. */
  equity: number;
  prices: Record<string, number | null>;
  /** Symbols whose newest bar is older than it should be. */
  stale: string[];
  engine_version: string;
  strategy_hash: string;
};

/** Keep charts light: at most `max` points, always including the last. */
export function downsample(points: Point[], max = 400): Point[] {
  if (points.length <= max) return points;
  const step = points.length / max;
  const out: Point[] = [];
  for (let i = 0; i < max; i++) out.push(points[Math.floor(i * step)]);
  out[out.length - 1] = points[points.length - 1];
  return out;
}

const thin = (b: Benchmark): Benchmark => ({ ...b, equity: downsample(b.equity) });

export function summarize(r: { description: string[]; result: BacktestResult }): BacktestSummary {
  const { fills: _fills, returns: _returns, ...rest } = r.result;
  void _fills;
  void _returns;
  return {
    ...rest,
    equity: downsample(rest.equity),
    benchmark: rest.benchmark && thin(rest.benchmark),
    equal_weight: thin(rest.equal_weight),
    trades: rest.trades.slice(-250),
    description: r.description,
  };
}

/** What we keep of a parameter search. */
export type SearchSummary = Omit<OptimizeResponse, "strategy_hashes">;

export function summarizeSearch(r: OptimizeResponse): SearchSummary {
  const { strategy_hashes: _hashes, ...rest } = r;
  void _hashes;
  const o = rest.out_of_sample;
  return {
    ...rest,
    out_of_sample: {
      ...o,
      equity: downsample(o.equity),
      benchmark: o.benchmark && thin(o.benchmark),
      equal_weight: thin(o.equal_weight),
    },
  };
}
