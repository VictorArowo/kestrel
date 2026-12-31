// Well-known strategies with blanks to fill in. Visitors send a recipe's name and values, never
// rules, so everything the public route can run is written here.

import type { StrategySpec } from "@/lib/engine";

export type Blank =
  | { kind: "number"; label: string; value: number; min: number; max: number }
  | { kind: "symbol"; label: string; value: string }
  | { kind: "symbols"; label: string; value: string; min: number; max: number }
  | { kind: "month"; label: string; value: number };

export type Values = Record<string, string | number>;

export type Recipe = {
  id: string;
  name: string;
  /** The strategy as a sentence, with `{blank}` where a value goes. */
  sentence: string;
  blanks: Record<string, Blank>;
  build: (v: Values) => Pick<StrategySpec, "universe" | "rules" | "risk">;
  /** Rules about how the values fit together. */
  check?: (v: Values) => string | null;
};

export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const n = (label: string, value: number, min: number, max: number): Blank => ({ kind: "number", label, value, min, max });
const one = (value = "SPY"): Blank => ({ kind: "symbol", label: "Symbol", value });
const many = (value: string, min: number, max: number): Blank => ({ kind: "symbols", label: "Symbols, separated by spaces", value, min, max });

const price = { price: {} };
const sma = (period: unknown) => ({ sma: { period } });
const ALL = { buy: { percent_of_portfolio: 100 } };
const OUT = { sell: {} };

/** Everything in one symbol, or everything in cash. */
const inOut = (symbol: unknown, enter: unknown, leave: unknown) =>
  ({
    universe: { symbols: [symbol] },
    rules: [
      { when: enter, then: ALL },
      { when: leave, then: OUT },
    ],
  }) as ReturnType<Recipe["build"]>;

export const split = (symbols: unknown) => [
  ...new Set(
    String(symbols)
      .toUpperCase()
      .split(/[\s,]+/)
      .filter(Boolean),
  ),
];

export const RECIPES: Recipe[] = [
  {
    id: "golden-cross",
    name: "Golden cross",
    sentence: "Hold {symbol} while its {fast}-day average is above its {slow}-day average. Otherwise hold cash.",
    blanks: { symbol: one(), fast: n("Fast average, days", 50, 2, 200), slow: n("Slow average, days", 200, 5, 300) },
    check: (v) => (Number(v.fast) < Number(v.slow) ? null : "The first average has to be shorter than the second."),
    build: (v) => inOut(v.symbol, { gt: [sma(v.fast), sma(v.slow)] }, { lt: [sma(v.fast), sma(v.slow)] }),
  },
  {
    id: "above-average",
    name: "Trend filter",
    sentence: "Hold {symbol} while its price is above its {days}-day average. Otherwise hold cash.",
    blanks: { symbol: one("QQQ"), days: n("Average, days", 200, 5, 300) },
    build: (v) => inOut(v.symbol, { gt: [price, sma(v.days)] }, { lt: [price, sma(v.days)] }),
  },
  {
    id: "rsi",
    name: "Buy oversold (RSI)",
    sentence: "Buy {symbol} when its {days}-day RSI falls below {low}. Sell when it rises above {high}.",
    blanks: { symbol: one(), days: n("RSI, days", 14, 2, 50), low: n("Buy below", 30, 1, 60), high: n("Sell above", 70, 20, 99) },
    check: (v) => (Number(v.low) < Number(v.high) ? null : "The buy level has to be below the sell level."),
    build: (v) => inOut(v.symbol, { lt: [{ rsi: { period: v.days } }, v.low] }, { gt: [{ rsi: { period: v.days } }, v.high] }),
  },
  {
    id: "macd",
    name: "MACD crossover",
    sentence: "Hold {symbol} while its MACD ({fast}, {slow}, {signal}) is above its signal line. Otherwise hold cash.",
    blanks: { symbol: one(), fast: n("Fast, days", 12, 2, 50), slow: n("Slow, days", 26, 3, 100), signal: n("Signal, days", 9, 2, 50) },
    check: (v) => (Number(v.fast) < Number(v.slow) ? null : "The first number has to be smaller than the second."),
    build: (v) => {
      const m = { fast: v.fast, slow: v.slow, signal: v.signal };
      const line = { macd: m };
      const signal = { macd: { ...m, line: "signal" } };
      return inOut(v.symbol, { gt: [line, signal] }, { lt: [line, signal] });
    },
  },
  {
    id: "breakout",
    name: "Breakout",
    sentence: "Buy {symbol} when it closes at a new {high}-day high. Sell when it closes at a new {low}-day low.",
    blanks: { symbol: one("BTC/USD"), high: n("High, days", 50, 2, 250), low: n("Low, days", 20, 2, 250) },
    build: (v) => inOut(v.symbol, { gte: [price, { highest: { period: v.high } }] }, { lte: [price, { lowest: { period: v.low } }] }),
  },
  {
    id: "seasonal",
    name: "Sell in May",
    sentence: "Buy {symbol} at the start of {enter}. Sell at the start of {leave}.",
    blanks: { symbol: one(), enter: { kind: "month", label: "Buy in", value: 11 }, leave: { kind: "month", label: "Sell in", value: 5 } },
    check: (v) => (v.enter === v.leave ? "Pick two different months." : null),
    build: (v) => {
      const [enter, leave] = [Number(v.enter), Number(v.leave)];
      const month = { month: {} };
      const from = (a: number, b: number) =>
        a < b ? { all: [{ gte: [month, a] }, { lt: [month, b] }] } : { any: [{ gte: [month, a] }, { lt: [month, b] }] };
      return inOut(v.symbol, from(enter, leave), from(leave, enter));
    },
  },
  {
    id: "momentum",
    name: "Momentum rotation",
    sentence: "Each month, hold the {top} that rose most over the past {days} trading days, out of {symbols}.",
    blanks: { top: n("How many to hold", 3, 1, 10), days: n("Look back, trading days", 126, 5, 252), symbols: many("XLB XLE XLF XLI XLK XLP XLU XLV XLY", 2, 15) },
    check: (v) => (Number(v.top) < split(v.symbols).length ? null : "Hold fewer than are on the list, or there's nothing to choose."),
    build: (v) =>
      ({
        universe: { symbols: split(v.symbols) },
        rules: [{ when: { schedule: "monthly" }, then: { rebalance: { top: v.top, by: { return: { period: v.days } } } } }],
      }) as ReturnType<Recipe["build"]>,
  },
];

export const recipeOf = (id: string) => RECIPES.find((r) => r.id === id);

export const defaults = (r: Recipe): Values => Object.fromEntries(Object.entries(r.blanks).map(([k, b]) => [k, b.value]));

/** A US-listed ticker, such as NVDA or BRK.B. Whether it has any prices is for the engine to say. */
export const isTicker = (s: string) => /^[A-Z]{1,5}(\.[A-Z])?$/.test(s);

/** Reads values a visitor sent, keeping only what the recipe asks for. Throws with a message to show. */
export function readValues(r: Recipe, given: Record<string, unknown>, known: (symbol: string) => boolean): Values {
  const out: Values = {};
  for (const [key, b] of Object.entries(r.blanks)) {
    const raw = given[key] ?? b.value;
    if (b.kind === "number" || b.kind === "month") {
      const [min, max] = b.kind === "month" ? [1, 12] : [b.min, b.max];
      const x = typeof raw === "string" && raw.trim() === "" ? NaN : Number(raw);
      if (!Number.isInteger(x) || x < min || x > max) throw new Error(`${b.label}: use a whole number from ${min} to ${max}.`);
      out[key] = x;
      continue;
    }
    const symbols = split(String(raw).slice(0, 200));
    const [min, max] = b.kind === "symbol" ? [1, 1] : [b.min, b.max];
    if (symbols.length < min || symbols.length > max) {
      throw new Error(b.kind === "symbol" ? "Use one symbol, like SPY, NVDA or BTC/USD." : `List ${min} to ${max} symbols.`);
    }
    const unknown = symbols.filter((s) => !known(s));
    if (unknown.length) {
      throw new Error(`${unknown.map((s) => s.slice(0, 12)).join(", ")}: use US tickers like SPY or NVDA, or coins like BTC/USD.`);
    }
    out[key] = symbols.join(" ");
  }
  const problem = r.check?.(out);
  if (problem) throw new Error(problem);
  return out;
}

/** The sentence with its blanks filled in. */
export const describe = (r: Recipe, v: Values) =>
  r.sentence.replace(/\{(\w+)\}/g, (_, key: string) => (r.blanks[key].kind === "month" ? MONTHS[Number(v[key]) - 1] : String(v[key]).split(" ").join(", ")));

/** A link that opens this test again. */
export const linkTo = (r: Recipe, v: Values, start: string) =>
  `/test?${new URLSearchParams({ s: r.id, ...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)])), from: start })}`;
