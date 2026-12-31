// How a result earns or misses its verdict: the checks, the two periods kept apart, how uncertain
// the numbers are, and what tuning did out of sample. No hooks, so pages and chat cards share it.

import type { BacktestSummary, Evidence, Metrics, SearchSummary, VerdictOutcome } from "@/lib/engine";
import { date, num, pct, tone } from "@/lib/format";
import { type ResearchReport, type ResearchState, standing } from "@/lib/research";
import { EquityChart } from "./equity-chart";

/** Green and red only ever mean up and down here, so a verdict is told apart by weight and mark. */
const VERDICT_STYLE: Record<VerdictOutcome, { mark: string; className: string }> = {
  worth_pursuing: { mark: "◆", className: "text-amber" },
  not_proven: { mark: "◇", className: "text-ink" },
  not_worth_pursuing: { mark: "×", className: "text-dim" },
};

/** The verdict or where the strategy stands, in one line. */
export function Standing({ report }: { report: Pick<ResearchReport, "final_status" | "record"> | null | undefined }) {
  const outcome = report?.final_status === "tested" ? report.record?.verdict.outcome : undefined;
  const style = outcome ? VERDICT_STYLE[outcome] : { mark: "·", className: "text-faint" };
  return (
    <span className={`whitespace-nowrap ${style.className}`}>
      <span aria-hidden>{style.mark} </span>
      {report ? standing(report) : "no locked test"}
    </span>
  );
}

const UNTESTED = {
  used: "Another version from the same conversation took this idea's final test, so this one can never be judged on data nobody had looked at. Everything below comes from the research period.",
  locked: "Nobody has looked at the locked window yet, so there is no verdict. Everything below comes from the research period.",
  tested: "",
};

export function VerdictPanel({ report }: { report: ResearchReport }) {
  const { record, windows: w } = report;
  const verdict = record?.verdict;
  const style = verdict ? VERDICT_STYLE[verdict.outcome] : { mark: "·", className: "text-dim" };
  const failed = verdict?.checks.filter((c) => !c.passed).length ?? 0;
  const tries = `${report.trials} ${report.trials === 1 ? "variant" : "variants"} tried`;
  const reused = record?.earlier_final_tests ?? report.earlier_final_tests;
  return (
    <section className="panel p-4 sm:p-5" aria-label="Verdict">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 className={`font-sans text-2xl tracking-tight ${style.className}`} style={{ fontStretch: "100%" }}>
          <span className="font-mono text-lg mr-2" aria-hidden>
            {style.mark}
          </span>
          {standing(report)}
        </h2>
        <span className="text-2xs text-dim">
          {tries}
          {verdict && `, ${verdict.checks.length - failed} of ${verdict.checks.length} checks passed`}
        </span>
      </div>
      <p className="prose-agent mt-1 !text-dim">{verdict?.summary ?? UNTESTED[report.final_status]}</p>
      {verdict && (
        <ul className="mt-4 text-xs">
          {verdict.checks.map((c) => (
            <li key={c.id} className="border-t border-line py-2 grid grid-cols-[3rem_1fr] gap-x-3">
              <span className={c.passed ? "text-dim" : "text-amber"}>{c.passed ? "pass" : "fail"}</span>
              <span>
                <span className="text-ink">{c.label}</span>
                <span className="block text-2xs text-dim mt-0.5">{c.detail}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-2xs text-faint mt-3 max-w-[90ch]">
        Researched on {w.start} to {w.research_end}. The final test covers {w.final_start} to {w.final_end}, which the
        server keeps locked and opens only once. The verdict comes from fixed rules, not from the AI.
        {reused > 0 && (
          <span className="text-amber">
            {" "}
            {reused} earlier final {reused === 1 ? "test" : "tests"} in other conversations used much the same symbols and dates, so this
            window wasn&apos;t entirely unseen.
          </span>
        )}
      </p>
    </section>
  );
}

type Period = Pick<BacktestSummary, "metrics" | "benchmark" | "equal_weight" | "start" | "end">;

/** Both periods side by side, never added together. */
export function PeriodTable({ research, final }: { research: Period; final: Period | null }) {
  const rows: [string, (p: Period) => Metrics | undefined][] = [
    ["strategy", (p) => p.metrics],
    [research.benchmark?.symbol ?? "market", (p) => p.benchmark?.metrics],
    ["equal weight", (p) => p.equal_weight?.metrics],
  ];
  const cells = (m: Metrics | undefined, strong: boolean) => (
    <>
      <td className={`py-1.5 pl-5 text-right ${strong ? "" : "opacity-80"} ${tone(m?.total_return_pct)}`}>{pct(m?.total_return_pct)}</td>
      <td className={`py-1.5 pl-3 text-right ${strong ? "" : "opacity-80"} ${tone(m?.cagr_pct)}`}>{pct(m?.cagr_pct)}</td>
      <td className="py-1.5 pl-3 text-right">{num(m?.sharpe)}</td>
      <td className={`py-1.5 pl-3 text-right ${tone(m?.max_drawdown_pct)}`}>{pct(m?.max_drawdown_pct)}</td>
    </>
  );
  const heads = ["return", "a year", "sharpe", "max dd"].map((h, i) => (
    <th key={h} className={`font-normal pb-1.5 text-right ${i ? "pl-3" : "pl-5"}`}>
      {h}
    </th>
  ));
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-2xs whitespace-nowrap">
        <thead>
          <tr className="text-left">
            <td></td>
            <th colSpan={4} className="font-normal pl-5 text-right text-dim">
              research, {date(research.start)} to {date(research.end)}
            </th>
            {final && (
              <th colSpan={4} className="font-normal pl-5 text-right text-ink">
                final test, {date(final.start)} to {date(final.end)}
              </th>
            )}
          </tr>
          <tr className="text-dim">
            <td></td>
            {heads}
            {final && heads}
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, get], i) => (
            <tr key={label} className="border-t border-line">
              <th scope="row" className={`font-normal text-left py-1.5 ${i ? "text-dim" : "text-ink"}`}>
                {label}
              </th>
              {cells(get(research), i === 0)}
              {final && cells(get(final), i === 0)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The Sharpe ratio as the range it could really be, with zero and the luck line for scale. */
export function SharpeRanges({ items }: { items: { label: string; evidence: Evidence }[] }) {
  const values = items.flatMap(({ evidence: e }) => [...e.ci95, e.luck_sharpe]);
  const lo = Math.min(0, ...values) - 0.2;
  const hi = Math.max(0, ...values) + 0.2;
  const at = (v: number) => `${((v - lo) / (hi - lo)) * 100}%`;
  return (
    <div className="space-y-3 text-2xs">
      {items.map(({ label, evidence: e }) => (
        <div key={label} className="grid grid-cols-[4.5rem_1fr] items-center gap-x-3">
          <span className="text-dim">{label}</span>
          <div
            className="relative h-9"
            role="img"
            aria-label={`${label}: Sharpe ${num(e.sharpe)}, 95% range ${num(e.ci95[0])} to ${num(e.ci95[1])}${e.trials > 1 ? `; luck alone would reach ${num(e.luck_sharpe)}` : ""}`}
            title={`Sharpe ${num(e.sharpe)}, 95% range ${num(e.ci95[0])} to ${num(e.ci95[1])}`}
          >
            <i className="absolute inset-y-0 w-px bg-line-strong" style={{ left: at(0) }} aria-hidden />
            {e.trials > 1 && (
              <i className="absolute inset-y-0 border-l border-dashed border-dim" style={{ left: at(e.luck_sharpe) }} aria-hidden />
            )}
            <i
              className="absolute top-2 h-1 rounded-[2px]"
              style={{ left: at(e.ci95[0]), width: `calc(${at(e.ci95[1])} - ${at(e.ci95[0])})`, background: "var(--color-series-strategy)", opacity: 0.45 }}
              aria-hidden
            />
            <i
              className="absolute top-[5px] w-2.5 h-2.5 -ml-[5px] rounded-full"
              style={{ left: at(e.sharpe), background: "var(--color-series-strategy)", boxShadow: "0 0 0 2px var(--color-panel)" }}
              aria-hidden
            />
            <span className="absolute bottom-0 -translate-x-1/2 text-ink" style={{ left: at(e.sharpe) }}>
              {num(e.sharpe)}
            </span>
          </div>
        </div>
      ))}
      <p className="text-dim">
        The dot is the Sharpe measured; the bar is where the true one plausibly lies (95%). The solid line is zero.
        {items.some((i) => i.evidence.trials > 1) &&
          ` The dashed line is what the best of ${items[0].evidence.trials} tries would show with no skill at all.`}
      </p>
    </div>
  );
}

const short = (path: string) => {
  const parts = path.split(".");
  return parts.slice(-2).join(".");
};

/** What retuning on a schedule would have earned, and what each fold chose. */
export function WalkForward({ search, height = 200 }: { search: SearchSummary; height?: number }) {
  const o = search.out_of_sample;
  return (
    <div className="space-y-4">
      <p className="text-xs text-dim max-w-[80ch]">
        Each fold picked parameters on the past and was scored on the stretch after it. Joined together, those stretches returned{" "}
        <span className="text-ink">{pct(o.metrics.total_return_pct)}</span> at a Sharpe of <span className="text-ink">{num(o.metrics.sharpe)}</span>,
        against {pct(o.equal_weight.metrics.total_return_pct)} and {num(o.equal_weight.metrics.sharpe)} for equal weight. It was ahead in{" "}
        {o.folds_beating_equal_weight} of {o.folds} folds.
      </p>
      <EquityChart equity={o.equity} benchmark={o.benchmark?.equity} benchmarkLabel={o.benchmark?.symbol} equalWeight={o.equal_weight.equity} height={height} />
      <div className="overflow-x-auto">
        <table className="w-full text-xs whitespace-nowrap">
          <thead>
            <tr className="text-dim text-left">
              <th className="font-normal py-1 pr-4">tested on</th>
              {search.params.map((p) => (
                <th key={p.path} className="font-normal py-1 pr-4 text-right" title={p.path}>
                  {short(p.path)}
                </th>
              ))}
              <th className="font-normal py-1 pr-4 text-right">return</th>
              <th className="font-normal py-1 pr-4 text-right">equal weight</th>
              <th className="font-normal py-1 text-right">ahead</th>
            </tr>
          </thead>
          <tbody>
            {search.folds.map((f) => (
              <tr key={f.test[0]} className="border-t border-line">
                <td className="py-1 pr-4 text-dim">
                  {date(f.test[0])} to {date(f.test[1])}
                </td>
                {f.values.map((v, i) => (
                  <td key={search.params[i].path} className="py-1 pr-4 text-right">
                    {String(v)}
                  </td>
                ))}
                <td className={`py-1 pr-4 text-right ${tone(f.test_return_pct)}`}>{pct(f.test_return_pct)}</td>
                <td className={`py-1 pr-4 text-right ${tone(f.equal_weight_return_pct)}`}>{pct(f.equal_weight_return_pct)}</td>
                <td className="py-1 text-right">{f.beat_equal_weight ? "yes" : "no"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Every combination's score as a grid. A broad bright area is sturdier than one bright cell. */
export function Surface({ search }: { search: SearchSummary }) {
  const [x, y, ...rest] = search.params;
  const columns = x.values.length;
  const lines = y?.values.length ?? 1;
  // With a third parameter, each cell is its average over that one's values.
  const layers = search.surface.length / (columns * lines);
  const cells = Array.from({ length: lines }, (_, row) =>
    Array.from({ length: columns }, (_, col) => {
      const scores = Array.from({ length: layers }, (_, l) => search.surface[col + columns * (row + lines * l)]?.score).filter((s) => s != null);
      return scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
    }),
  );
  const known = cells.flat().filter((s) => s != null);
  const [lo, hi] = [Math.min(...known), Math.max(...known)];
  const strength = (s: number) => (hi > lo ? (s - lo) / (hi - lo) : 0.5);
  const s = search.stability;
  const digits = search.objective === "return" ? 0 : 2;
  const suggested = search.suggested.values;
  return (
    <div className="space-y-3">
      <div className="overflow-x-auto">
        <table className="text-2xs border-separate" style={{ borderSpacing: 2 }}>
          <caption className="text-left text-dim pb-2 caption-top">
            {search.objective} by {short(x.path)} (across){y && ` and ${short(y.path)} (down)`}
            {rest.length > 0 && `, averaged over ${short(rest[0].path)}`}
          </caption>
          <thead>
            <tr>
              <td></td>
              {x.values.map((v) => (
                <th key={String(v)} scope="col" className="font-normal text-dim px-1">
                  {String(v)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {cells.map((row, r) => (
              <tr key={r}>
                <th scope="row" className="font-normal text-dim text-right pr-2">
                  {y ? String(y.values[r]) : ""}
                </th>
                {row.map((score, c) => {
                  const chosen = rest.length === 0 && x.values[c] === suggested[0] && (!y || y.values[r] === suggested[1]);
                  const k = score == null ? 0 : strength(score);
                  return (
                    <td
                      key={c}
                      className={`h-8 min-w-14 px-1 text-center ${chosen ? "outline outline-1 outline-ink" : ""}`}
                      style={{
                        background: score == null ? "transparent" : `color-mix(in oklab, #ffb000 ${Math.round(8 + 72 * k)}%, #0b0f12)`,
                        color: score == null ? "var(--color-faint)" : k > 0.55 ? "#000" : "var(--color-ink)",
                      }}
                      title={`${short(x.path)} ${x.values[c]}${y ? `, ${short(y.path)} ${y.values[r]}` : ""}: ${score == null ? "never traded or not valid" : num(score, digits)}${chosen ? " (suggested)" : ""}`}
                    >
                      {score == null ? "—" : num(score, digits)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-2xs text-dim max-w-[80ch]">
        These scores cover the whole research period, so they show the shape of the grid, not what to expect. The outlined cell is the
        middle of the best region. {pct(s.beats_equal_weight_pct, 0, false)} of the combinations that traded scored better than equal
        weight, and the folds chose {s.distinct_choices} different {s.distinct_choices === 1 ? "combination" : "combinations"}.
      </p>
    </div>
  );
}

/** One line of context for a research result in a chat. */
export function ResearchLine({ state }: { state: ResearchState }) {
  return (
    <div className="text-2xs text-dim">
      research period only, up to {state.windows.research_end}. {state.trials} {state.trials === 1 ? "variant" : "variants"} tried.{" "}
      {state.final_status === "locked" && <>Final test locked.</>}
      {state.final_status === "tested" && <span className="text-ink">This version took the final test.</span>}
      {state.final_status === "used" && <span className="text-amber">Final test already used on another version.</span>}
      {state.earlier_final_tests > 0 && (
        <span className="text-amber">
          {" "}
          Much the same symbols and dates have had {state.earlier_final_tests} final {state.earlier_final_tests === 1 ? "test" : "tests"} in other
          conversations.
        </span>
      )}
    </div>
  );
}
