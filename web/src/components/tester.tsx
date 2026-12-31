"use client";

import { useEffect, useRef, useState } from "react";
import { EquityChart } from "@/components/equity-chart";
import { Range } from "@/components/range";
import { date, money, num, pct } from "@/lib/format";
import { defaults, linkTo, MONTHS, type Recipe, RECIPES, recipeOf, split, type Values } from "@/lib/recipes";
import type { TestResult } from "@/lib/test-result";

export const FIRST_DAY = "2017-02-01";
const POPULAR = ["SPY", "QQQ", "NVDA", "AAPL", "MSFT", "TSLA", "AMZN", "GLD", "TLT", "IWM", "BTC/USD", "ETH/USD", "SOL/USD"];

export type Start = { recipe: string; values: Values; from: string };

/** Every version tried in this tab. The more there are, the better the best one looks by luck. */
function countTry(key: string): number {
  try {
    const seen = new Set<string>(JSON.parse(sessionStorage.getItem("tries") ?? "[]"));
    seen.add(key);
    sessionStorage.setItem("tries", JSON.stringify([...seen]));
    return seen.size;
  } catch {
    return 1;
  }
}

export function Tester({ initial, lead = false }: { initial?: Start; lead?: boolean }) {
  const [recipe, setRecipe] = useState<Recipe>(recipeOf(initial?.recipe ?? "") ?? RECIPES[0]);
  const [values, setValues] = useState<Values>(initial?.values ?? defaults(RECIPES[0]));
  const [from, setFrom] = useState(initial?.from ?? FIRST_DAY);
  const [state, setState] = useState<{ busy: boolean; error?: string; result?: TestResult }>({ busy: false });
  const latest = useRef(0);

  async function run(r: Recipe, v: Values, start: string) {
    const id = ++latest.current;
    setState((s) => ({ ...s, busy: true, error: undefined }));
    const tries = countTry(JSON.stringify([r.id, v, start]));
    let next: { error?: string; result?: TestResult };
    try {
      const res = await fetch("/api/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ recipe: r.id, values: v, start, tries }),
      });
      const body = await res.json();
      next = res.ok ? { result: body } : { error: body.error };
    } catch {
      next = { error: "Couldn't reach Kestrel. Check your connection and try again." };
    }
    // A slower, older answer mustn't replace a newer one.
    if (id === latest.current) setState({ busy: false, ...next });
  }

  useEffect(() => {
    // A shared link shows its result straight away.
    const r = recipeOf(initial?.recipe ?? "");
    if (!initial || !r) return;
    const soon = setTimeout(() => void run(r, initial.values, initial.from), 0);
    return () => clearTimeout(soon);
  }, [initial]);

  function pick(r: Recipe) {
    latest.current++;
    setRecipe(r);
    setValues(defaults(r));
    setState({ busy: false });
  }

  return (
    <div>
      <div className="flex flex-wrap gap-2 mb-3" role="group" aria-label="Strategy">
        {RECIPES.map((r) => (
          <button
            key={r.id}
            type="button"
            aria-pressed={r.id === recipe.id}
            onClick={() => pick(r)}
            className={`h-8 px-3 border rounded-[2px] text-xs cursor-pointer ${
              r.id === recipe.id ? "border-amber text-amber" : "border-line-strong text-dim hover:text-ink hover:border-dim"
            }`}
          >
            {r.name}
          </button>
        ))}
      </div>
      <form
        className="panel p-4 sm:p-5"
        onSubmit={(e) => {
          e.preventDefault();
          void run(recipe, values, from);
        }}
      >
        <div className={`font-sans text-ink leading-[2.6rem] ${lead ? "text-lg sm:text-xl" : "text-lg"}`} style={{ fontStretch: "100%" }}>
          {recipe.sentence.split(/(\{\w+\})/).map((part, i) => {
            const key = /^\{(\w+)\}$/.exec(part)?.[1];
            return key ? (
              <Field key={`${recipe.id}-${key}`} blank={recipe.blanks[key]} value={values[key]} onChange={(x) => setValues((v) => ({ ...v, [key]: x }))} />
            ) : (
              <span key={i}>{part}</span>
            );
          })}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-3">
          <label className="text-xs text-dim flex items-center gap-2">
            on prices since
            <input
              type="date"
              required
              min={FIRST_DAY}
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              className="h-8 px-2 bg-raised border border-line-strong rounded-[2px] text-ink"
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={state.busy}>
            {state.busy ? "Testing…" : "Test it"}
          </button>
        </div>
        <datalist id="symbols">
          {POPULAR.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      </form>
      <div aria-live="polite">
        {state.error && <p className="mt-3 text-sm text-ink border-l-2 border-amber pl-3">{state.error}</p>}
        {state.result && <Result r={state.result} stale={state.busy} />}
      </div>
    </div>
  );
}

const field = "bg-raised border-0 border-b border-amber text-amber font-mono text-base h-8 px-1.5 mx-0.5 rounded-t-[2px] align-baseline";

function Field({ blank, value, onChange }: { blank: Recipe["blanks"][string]; value: string | number; onChange: (v: string | number) => void }) {
  if (blank.kind === "month") {
    return (
      <select aria-label={blank.label} className={field} value={value} onChange={(e) => onChange(Number(e.target.value))}>
        {MONTHS.map((m, i) => (
          <option key={m} value={i + 1}>
            {m}
          </option>
        ))}
      </select>
    );
  }
  if (blank.kind === "number") {
    return (
      <input
        aria-label={blank.label}
        className={`${field} text-center [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none`}
        style={{ width: `${Math.max(3, String(value).length + 1.5)}ch` }}
        type="number"
        inputMode="numeric"
        required
        min={blank.min}
        max={blank.max}
        value={value}
        onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))}
      />
    );
  }
  return (
    <input
      aria-label={blank.label}
      className={`${field} uppercase max-w-full [&::-webkit-calendar-picker-indicator]:!hidden`}
      style={{ width: `calc(${Math.max(4, String(value).length + 1)}ch + 0.75rem)` }}
      list={blank.kind === "symbol" ? "symbols" : undefined}
      autoComplete="off"
      autoCapitalize="characters"
      spellCheck={false}
      required
      maxLength={120}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

const HEADLINE = {
  held_up: "It held up.",
  cant_tell: "Can't tell it from luck.",
  fell_short: "It fell short.",
};

function Result({ r, stale }: { r: TestResult; stale: boolean }) {
  const { result: o } = r;
  const symbols = split(String(r.values.symbol ?? r.values.symbols));
  const holding = symbols.length === 1 ? `holding ${symbols[0]}` : `holding all ${symbols.length} equally`;
  const grew = (total: number) => money(10_000 * (1 + total / 100));
  const recipe = recipeOf(r.recipe)!;
  const later = date(o.start) > r.asked && o.start - Date.parse(r.asked) / 1000 > 10 * 86_400;
  const [low, high] = o.alpha_ci95;
  const reach = Math.max(Math.abs(low), Math.abs(high), 5) * 1.05;
  const why = {
    held_up: `It earned more than ${holding} explains, and by more than luck would after ${r.tries === 1 ? "one try" : `${r.tries} tries`}.`,
    cant_tell:
      o.fills < 40
        ? `It only traded ${o.fills} ${o.fills === 1 ? "time" : "times"}. That's too few to judge.`
        : `Whatever edge it has is small next to the uncertainty.`,
    fell_short: `You'd have ${o.benchmark.total_return_pct > 0 ? "made more" : "lost less"} by ${holding}, with a better return for the risk.`,
  }[o.outcome];

  return (
    <section className={`mt-6 transition-opacity ${stale ? "opacity-50" : ""}`}>
      <h2 className="font-sans text-2xl text-ink mb-1" style={{ fontStretch: "100%" }}>
        {HEADLINE[o.outcome]}
      </h2>
      <div className="prose-agent">
        <p>
          {why} $10,000 became <strong>{grew(o.strategy.total_return_pct)}</strong>, against <strong>{grew(o.benchmark.total_return_pct)}</strong> from{" "}
          {holding}.
        </p>
      </div>

      <div className="mt-4 grid lg:grid-cols-[1.6fr_1fr] gap-4">
        <div className="panel p-3">
          <EquityChart equity={r.curves.strategy} benchmark={r.curves.benchmark} benchmarkLabel={holding} height={260} />
        </div>
        <div className="panel p-4 text-xs content-start">
          <dl className="grid grid-cols-[1fr_auto_auto] gap-x-5 gap-y-1.5">
            <dt className="text-faint">{`${date(o.start)} on`}</dt>
            <dd className="text-right text-faint">strategy</dd>
            <dd className="text-right text-faint">holding</dd>
            <Line name="a year" a={pct(o.strategy.cagr_pct)} b={pct(o.benchmark.cagr_pct)} />
            <Line name="worst fall" a={pct(o.strategy.max_drawdown_pct, 0)} b={pct(o.benchmark.max_drawdown_pct, 0)} />
            <Line name="return for risk" a={num(o.strategy.sharpe)} b={num(o.benchmark.sharpe)} />
            <Line name="time in cash" a={pct(o.cash_pct, 0, false)} b="0%" />
            <Line name="buys and sells" a={String(o.fills)} b="—" />
          </dl>
          <p className="text-dim mt-5 mb-1">Earned a year beyond its market exposure, with 95% range</p>
          <Range low={low} mid={o.alpha_pct} high={high} min={-reach} max={reach} />
        </div>
      </div>

      <ul className="mt-4 text-xs text-dim space-y-1.5 max-w-[80ch]">
        {r.tries > 1 && (
          <li>
            You&apos;ve tried <span className="text-ink">{r.tries} versions</span>. The best of {r.tries} looks good by luck alone, so each new one has more to
            prove.
          </li>
        )}
        {later && <li>The test starts on {date(o.start)}, once there&apos;s enough price history for these rules.</li>}
        <li>
          Did you pick this because you&apos;d seen it work? Then set the date to when you first heard of it. Earlier prices are what made it look
          good.
        </li>
        <li>Trades at the next day&apos;s open with slippage and fees. Idle cash earns the Treasury bill rate. Not investment advice.</li>
      </ul>
      <Share path={linkTo(recipe, r.values, r.asked)} />
    </section>
  );
}

function Line({ name, a, b }: { name: string; a: string; b: string }) {
  return (
    <>
      <dt className="text-dim">{name}</dt>
      <dd className="text-right text-ink">{a}</dd>
      <dd className="text-right text-dim">{b}</dd>
    </>
  );
}

function Share({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-4 flex items-center gap-4">
      <button
        type="button"
        className="btn"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(new URL(path, location.origin).href);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
            location.assign(path);
          }
        }}
      >
        {copied ? "Copied" : "Copy link to this test"}
      </button>
    </div>
  );
}
