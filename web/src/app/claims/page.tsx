import type { Metadata } from "next";
import { type ClaimResult, claims, OUTCOME, tally, testedTo } from "@/lib/claims";
import { num, pct } from "@/lib/format";

const REPO = "https://github.com/VictorArowo/kestrel/blob/main/claims";

export const metadata: Metadata = {
  title: "Do famous trading strategies still work?",
  description: `${tally.total} well-known strategies, tested on the years after they were published. ${tally.heldUp === 0 ? "None" : tally.heldUp} held up.`,
};

export default function Claims() {
  return (
    <div>
      <section className="max-w-[860px] pt-6 mb-10">
        <h1 className="font-sans text-3xl sm:text-4xl leading-tight text-ink tracking-tight mb-4" style={{ fontStretch: "100%" }}>
          {tally.total} famous trading strategies. {tally.heldUp === 0 ? "None" : tally.heldUp} held up.
        </h1>
        <div className="prose-agent">
          <p>
            Each one was public before the period it&apos;s tested on, so its author couldn&apos;t have fitted it to these years. The rules and
            pass marks were fixed before the tests were run.
          </p>
          <p>
            {tally.earnedLess} of {tally.total} earned less than simply holding, and {tally.worseRatio} earned less for the risk they took. What most of
            them did deliver is a smoother ride: {tally.smallerFall} had a worst fall at least 10 points smaller.
          </p>
        </div>
      </section>

      <section>
        <p className="lg:hidden text-2xs text-dim pb-3 border-b border-line">
          Figures after the slash are for simply holding. The dot is what each strategy earned a year beyond its market exposure, the line is its
          95% range, and the dotted mark is zero.
        </p>
        <div className="hidden lg:grid grid-cols-[1.5fr_0.7fr_1fr_1fr_2fr] gap-x-6 text-2xs text-dim pb-2 border-b border-line">
          <div>strategy</div>
          <div>verdict</div>
          <div>a year / holding</div>
          <div>worst fall / holding</div>
          <div>earned a year beyond its market exposure, with 95% range</div>
        </div>
        {claims.map((c) => (
          <Row key={c.claim.id} c={c} />
        ))}
      </section>

      <section className="mt-10 max-w-[860px]">
        <h2 className="text-dim mb-3">How to read this</h2>
        <div className="prose-agent">
          <ul>
            <li>
              <strong>Held up</strong> means it earned something its market exposure doesn&apos;t explain, with 95% confidence, at a better ratio of
              return to risk, over enough trades to judge.
            </li>
            <li>
              <strong>Fell short</strong> means it lost to holding on every count: return, return for the risk, and what was left after allowing for
              its exposure.
            </li>
            <li>
              <strong>Can&apos;t tell</strong> is everything else. It isn&apos;t a pass. Every range in the chart includes zero, so none of these
              results can be told apart from luck.
            </li>
            <li>
              About ten years is short, and it was a strong decade for US stocks, which is hard on anything that leaves them. A small edge could
              be real and still not show.
            </li>
            <li>
              Trades happen at the next morning&apos;s price and pay slippage, and idle cash earns the Treasury bill rate. With trading free, every
              verdict comes out the same.
            </li>
          </ul>
          <p>
            <a className="text-amber hover:underline" href={`${REPO}/README.md`}>
              The full method
            </a>
            , including the strategies left out and why, and{" "}
            <a className="text-amber hover:underline" href={`${REPO}/claims.json`}>
              the exact rules
            </a>
            . Tested to {testedTo}. Not investment advice.
          </p>
        </div>
      </section>
    </div>
  );
}

function Row({ c }: { c: ClaimResult }) {
  const { claim, result: r } = c;
  const [low, high] = r.alpha_ci95;
  const rules = c.rules.slice(1);
  const holding = claim.benchmark === "SPY" ? "the S&P 500" : "Bitcoin";
  return (
    <details className="group border-b border-line" id={claim.id}>
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden py-3 grid grid-cols-2 lg:grid-cols-[1.5fr_0.7fr_1fr_1fr_2fr] gap-x-6 gap-y-1.5 items-center hover:bg-panel">
        <div className="text-ink">
          <span className="text-faint inline-block w-4 group-open:rotate-90 transition-transform" aria-hidden>
            ▸
          </span>
          {claim.name}
        </div>
        <div className={`text-right lg:text-left ${r.outcome === "cant_tell" ? "text-dim" : "text-ink"}`}>{OUTCOME[r.outcome]}</div>
        <Pair label="a year" mine={pct(r.strategy.cagr_pct)} theirs={pct(r.benchmark.cagr_pct)} />
        <Pair label="worst fall" mine={pct(r.strategy.max_drawdown_pct, 0)} theirs={pct(r.benchmark.max_drawdown_pct, 0)} right />
        <Range low={low} mid={r.alpha_pct} high={high} />
      </summary>
      <div className="pb-5 pl-4 grid lg:grid-cols-2 gap-x-10 gap-y-4">
        <div className="prose-agent !text-sm !leading-6">
          <p>{claim.claim}</p>
          <p className="text-dim">{claim.source}</p>
          {rules.join("").length < 260 && (
            <ul>
              {rules.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
          <p className="text-dim">{claim.differences.join(" ")}</p>
        </div>
        <dl className="text-xs grid grid-cols-[1fr_auto_auto] gap-x-6 gap-y-1 content-start max-w-[420px]">
          <dt className="text-faint">since {claim.start}</dt>
          <dd className="text-right text-faint">strategy</dd>
          <dd className="text-right text-faint">holding {holding}</dd>
          <Line name="total return" a={pct(r.strategy.total_return_pct, 0)} b={pct(r.benchmark.total_return_pct, 0)} />
          <Line name="sharpe ratio" a={num(r.strategy.sharpe)} b={num(r.benchmark.sharpe)} />
          <Line name="time in cash" a={pct(r.cash_pct, 0, false)} b="0%" />
          <Line name="buys and sells" a={String(r.fills)} b="—" />
        </dl>
      </div>
    </details>
  );
}

function Pair({ label, mine, theirs, right = false }: { label: string; mine: string; theirs: string; right?: boolean }) {
  return (
    <div className={right ? "text-right lg:text-left" : ""}>
      <span className="block sm:inline lg:hidden text-2xs text-faint">{label} </span>
      <span className="whitespace-nowrap">
        <span className="text-ink">{mine}</span>
        <span className="text-faint"> / {theirs}</span>
      </span>
    </div>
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

/** Wide enough for every range in the data, so nothing is cut off. */
const MIN = -30;
const MAX = 20;
const at = (x: number) => ((x - MIN) / (MAX - MIN)) * 100;

function Range({ low, mid, high }: { low: number; mid: number; high: number }) {
  return (
    <div className="col-span-2 lg:col-span-1 flex items-center gap-4">
      <svg className="flex-1 h-5 min-w-0" role="img" aria-label={`${pct(mid)} a year, somewhere between ${pct(low)} and ${pct(high)}`}>
        <line x1={`${at(0)}%`} x2={`${at(0)}%`} y1="0" y2="20" stroke="var(--color-dim)" strokeWidth="1" strokeDasharray="2 2" />
        <line x1={`${at(low)}%`} x2={`${at(high)}%`} y1="10" y2="10" stroke="var(--color-series-strategy)" strokeWidth="2" opacity="0.55" />
        <circle cx={`${at(mid)}%`} cy="10" r="4" fill="var(--color-series-strategy)" />
      </svg>
      <span className="w-14 text-right text-xs text-ink">{pct(mid)}</span>
    </div>
  );
}
