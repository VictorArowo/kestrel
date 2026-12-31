import Link from "next/link";
import { notFound } from "next/navigation";
import { eq } from "drizzle-orm";
import type { Metadata } from "next";
import { conversations, db, strategies, strategyResearch } from "@/db";
import { DeployButton } from "@/components/deploy-button";
import { EquityChart } from "@/components/equity-chart";
import { MetricTable, TradeStats } from "@/components/metrics";
import { PeriodTable, SharpeRanges, Surface, VerdictPanel, WalkForward } from "@/components/research";
import type { BacktestSummary } from "@/lib/engine";
import { date, money, num, pct, pts, tone } from "@/lib/format";
import { LEGACY_LABEL } from "@/lib/research";
import { yearlyReturns } from "@/lib/returns";
import { isOwner } from "@/lib/owner";

export const dynamic = "force-dynamic";

async function load(id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const s = await db.query.strategies.findFirst({ where: eq(strategies.id, id) });
  if (!s || (!s.public && !(await isOwner()))) return null;
  return s;
}

export async function generateMetadata(props: PageProps<"/strategies/[id]">): Promise<Metadata> {
  const s = await load((await props.params).id);
  return { title: s?.name ?? "Strategy" };
}

export default async function StrategyPage(props: PageProps<"/strategies/[id]">) {
  const s = await load((await props.params).id);
  if (!s) notFound();
  const owner = await isOwner();
  const chatIsPublic = s.conversationId
    ? !!(await db.query.conversations.findFirst({ where: eq(conversations.id, s.conversationId), columns: { public: true } }))?.public
    : false;
  const research = await db.query.strategyResearch.findFirst({ where: eq(strategyResearch.strategyId, s.id) });
  const report = research?.report;
  const b = s.backtest;
  const final = report?.record?.final ?? null;

  return (
    <article className="space-y-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-[70ch]">
          <h1 className="font-sans text-2xl text-ink tracking-tight" style={{ fontStretch: "100%" }}>
            {s.name}
          </h1>
          {s.spec.description && (
            <p className="font-sans text-dim mt-1" style={{ fontStretch: "100%" }}>
              {s.spec.description}
            </p>
          )}
          <p className="text-2xs text-faint mt-2">
            {s.spec.universe.symbols.join(" ")}, {report ? "researched" : "backtested"} {date(b.start)} to {date(b.end)} with {money(b.initial_cash)}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {s.conversationId && (owner || chatIsPublic) && (
            <Link href={`/chat/${s.conversationId}`} className="btn">
              {owner ? "Open chat" : "Watch it being built"}
            </Link>
          )}
          {owner && <DeployButton strategyId={s.id} />}
        </div>
      </header>

      {report ? (
        <VerdictPanel report={report} />
      ) : (
        <section className="panel p-4" aria-label="Verdict">
          <h2 className="text-ink">{LEGACY_LABEL}</h2>
          <p className="prose-agent !text-dim mt-1">
            No data was held back, and nobody counted how many versions were tried. The figures below cover the whole period the
            strategy was built on, so they can&apos;t say whether it would work on days it hadn&apos;t seen.
          </p>
        </section>
      )}

      <section>
        <h2 className="text-dim mb-2">Rules</h2>
        <ul className="prose-agent space-y-1">
          {b.description.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </section>

      {report && (
        <section className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
          <div className="panel p-4">
            <h2 className="text-dim mb-3">Research and final test, kept apart</h2>
            <PeriodTable research={b} final={final} />
            {b.random_selection && (
              <p className="text-2xs text-dim mt-3">
                In research it beat {pct(b.random_selection.beats_pct, 0, false)} of {b.random_selection.runs} runs that picked at random from
                the same list, whose middle result was {pct(b.random_selection.median_return_pct)}.
              </p>
            )}
          </div>
          {b.evidence && (
            <div className="panel p-4">
              <h2 className="text-dim mb-3">How sure the Sharpe is</h2>
              <SharpeRanges
                items={[
                  { label: "research", evidence: b.evidence },
                  ...(final?.evidence ? [{ label: "final test", evidence: final.evidence }] : []),
                ]}
              />
            </div>
          )}
        </section>
      )}

      {final && <PeriodSection title="Final test" b={final} />}
      <PeriodSection title={report ? "Research period" : "Whole period"} b={b} />

      {report?.search && (
        <section>
          <h2 className="text-dim mb-2">Tuning, walk-forward inside the research period</h2>
          <div className="panel p-4 space-y-6">
            <WalkForward search={report.search} />
            <Surface search={report.search} />
          </div>
        </section>
      )}

      {report?.record && (
        <section>
          <h2 className="text-dim mb-2">The same rules, stretch by stretch</h2>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-dim text-left">
                <th className="font-normal py-1 pr-4">research stretch</th>
                <th className="font-normal py-1 pr-4 text-right">strategy</th>
                <th className="font-normal py-1 pr-4 text-right">equal weight</th>
                <th className="font-normal py-1 text-right">difference</th>
              </tr>
            </thead>
            <tbody>
              {report.record.consistency.folds.map((f) => (
                <tr key={f.start} className="border-t border-line">
                  <td className="py-1 pr-4 text-dim">
                    {date(f.start)} to {date(f.end)}
                  </td>
                  <td className={`py-1 pr-4 text-right ${tone(f.return_pct)}`}>{pct(f.return_pct)}</td>
                  <td className={`py-1 pr-4 text-right ${tone(f.equal_weight_return_pct)}`}>{pct(f.equal_weight_return_pct)}</td>
                  <td className={`py-1 text-right ${tone(f.return_pct - f.equal_weight_return_pct)}`}>
                    {pts(f.return_pct - f.equal_weight_return_pct)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <details className="text-xs">
        <summary className="cursor-pointer text-dim hover:text-ink">Strategy document</summary>
        <pre className="panel p-4 mt-2 overflow-x-auto text-2xs text-dim">{JSON.stringify(s.spec, null, 2)}</pre>
      </details>
      {b.strategy_hash && (
        <p className="text-2xs text-faint break-all">
          strategy {b.strategy_hash.slice(0, 12)}, data {b.data_hash?.slice(0, 12)}, engine {b.engine_version}
          {report?.record && `, verdict rules v${report.record.verdict.rules_version}`}
        </p>
      )}
    </article>
  );
}

/** One period's curve, statistics, years, holdings and trades. */
function PeriodSection({ title, b }: { title: string; b: BacktestSummary }) {
  const bench = b.benchmark;
  const own = b.equal_weight;
  const years = yearlyReturns(b.equity);
  const benchYears = bench ? yearlyReturns(bench.equity) : new Map<number, number>();
  const ownYears = own ? yearlyReturns(own.equity) : new Map<number, number>();
  const trades = [...b.trades].reverse().slice(0, 40);
  return (
    <section className="space-y-4">
      <h2 className="text-dim">
        {title}{" "}
        <span className="text-faint">
          {date(b.start)} to {date(b.end)}
        </span>
      </h2>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_370px]">
        <div className="panel p-4">
          <EquityChart
            equity={b.equity}
            benchmark={bench?.equity}
            benchmarkLabel={bench?.symbol}
            equalWeight={own?.equity}
            height={300}
          />
        </div>
        <div className="panel p-4 space-y-4">
          <MetricTable metrics={b.metrics} benchmark={bench?.metrics} benchmarkLabel={bench?.symbol} equalWeight={own?.metrics} />
          <p className="text-2xs text-dim">
            {money(b.initial_cash)} became {money(b.final_equity)}. Decisions after each close, fills at the next open,{" "}
            {b.config?.slippage_bps ?? 5} bps slippage, crypto fees {b.config?.crypto_fee_bps ?? 25} bps.
            {own && " Equal weight holds the strategy's own symbols, rebalanced monthly, at the same costs."}
          </p>
        </div>
      </div>
      <div className="panel p-4">
        <TradeStats metrics={b.metrics} />
      </div>
      {b.warnings.length > 0 && (
        <ul className="text-2xs text-amber max-w-[100ch]">
          {b.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <details className="text-xs">
        <summary className="cursor-pointer text-dim hover:text-ink">By year, holdings and trades</summary>
        <div className="mt-3 grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-2">
          <table className="w-full text-xs self-start">
            <thead>
              <tr className="text-dim text-left">
                <th className="font-normal py-1 pr-4">year</th>
                <th className="font-normal py-1 pr-4 text-right">strategy</th>
                {bench && <th className="font-normal py-1 pr-4 text-right">{bench.symbol}</th>}
                {own && <th className="font-normal py-1 text-right">equal weight</th>}
              </tr>
            </thead>
            <tbody>
              {[...years].map(([year, v]) => (
                <tr key={year} className="border-t border-line">
                  <td className="py-1 pr-4 text-dim">{year}</td>
                  <td className={`py-1 pr-4 text-right ${tone(v)}`}>{pct(v)}</td>
                  {bench && <td className={`py-1 pr-4 text-right ${tone(benchYears.get(year))}`}>{pct(benchYears.get(year))}</td>}
                  {own && <td className={`py-1 text-right ${tone(ownYears.get(year))}`}>{pct(ownYears.get(year))}</td>}
                </tr>
              ))}
            </tbody>
          </table>
          {b.holdings.length > 0 && (
            <table className="w-full text-xs self-start">
              <caption className="text-left text-dim py-1">held at the end</caption>
              <tbody>
                {b.holdings.map((h) => (
                  <tr key={h.symbol} className="border-t border-line">
                    <td className="py-1 pr-4">{h.symbol}</td>
                    <td className="py-1 pr-4 text-dim">since {date(h.entry_t)}</td>
                    <td className="py-1 pr-4 text-right">{money(h.value)}</td>
                    <td className={`py-1 text-right ${tone(h.return_pct)}`}>{pct(h.return_pct)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="mt-6 overflow-x-auto">
          <table className="w-full text-xs">
            <caption className="text-left text-dim py-1">
              latest trades <span className="text-faint">({b.metrics.trades} in total)</span>
            </caption>
            <thead>
              <tr className="text-dim text-left">
                <th className="font-normal py-1 pr-4">symbol</th>
                <th className="font-normal py-1 pr-4">bought</th>
                <th className="font-normal py-1 pr-4">sold</th>
                <th className="font-normal py-1 pr-4 text-right">days</th>
                <th className="font-normal py-1 pr-4 text-right">entry</th>
                <th className="font-normal py-1 pr-4 text-right">exit</th>
                <th className="font-normal py-1 pr-4 text-right">return</th>
                <th className="font-normal py-1">why it sold</th>
              </tr>
            </thead>
            <tbody>
              {trades.map((t, i) => (
                <tr key={`${t.symbol}${t.exit_t}${i}`} className="border-t border-line">
                  <td className="py-1 pr-4">{t.symbol}</td>
                  <td className="py-1 pr-4 text-dim">{date(t.entry_t)}</td>
                  <td className="py-1 pr-4 text-dim">{date(t.exit_t)}</td>
                  <td className="py-1 pr-4 text-right">{t.days_held}</td>
                  <td className="py-1 pr-4 text-right">{num(t.entry_price)}</td>
                  <td className="py-1 pr-4 text-right">{num(t.exit_price)}</td>
                  <td className={`py-1 pr-4 text-right ${tone(t.return_pct)}`}>{pct(t.return_pct)}</td>
                  <td className="py-1 text-dim">
                    {t.exit_reason}
                    {(t.exits ?? 1) > 1 && <span className="text-faint"> (in {t.exits} sales)</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
