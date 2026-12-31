import Link from "next/link";
import { notFound } from "next/navigation";
import { asc, desc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import { db, equitySnapshots, orders, portfolios, strategies } from "@/db";
import { EquityChart } from "@/components/equity-chart";
import { PortfolioControls, RunCycleButton } from "@/components/portfolio-controls";
import { Alerts, ReconcileStatusLine } from "@/components/portfolio-status";
import { engine, type Point } from "@/lib/engine";
import { date, money, num, pct, tone } from "@/lib/format";
import { isOwner } from "@/lib/owner";
import { alerts } from "@/paper/alerts";
import { DAY, isCrypto, isoDate } from "@/paper/dates";
import { history } from "@/paper/ledger";
import { align, maxDrawdown, pace, tally, value } from "@/paper/performance";
import { latestReconciliation } from "@/paper/reconcile";

export const dynamic = "force-dynamic";

async function load(id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const p = await db.query.portfolios.findFirst({ where: eq(portfolios.id, id) });
  if (!p) return null;
  if (await isOwner()) return p;
  if (!p.strategyId) return null;
  const s = await db.query.strategies.findFirst({ where: eq(strategies.id, p.strategyId), columns: { public: true } });
  return s?.public ? p : null;
}

export async function generateMetadata(props: PageProps<"/portfolios/[id]">): Promise<Metadata> {
  const p = await load((await props.params).id);
  return { title: p ? `${p.name} (paper)` : "Portfolio" };
}

/** The benchmark over the paper period, or null if the engine can't say. */
async function benchmarkOver(equity: Point[], symbol: string | undefined): Promise<Point[] | null> {
  if (!symbol || equity.length < 2) return null;
  try {
    return align(equity, await engine.bars(symbol, isoDate(equity[0].t - 10 * DAY)));
  } catch {
    return null;
  }
}

/** Shares to a sensible number of places, coins to all that matter. */
const units = (symbol: string, qty: number | null) => (qty == null ? "—" : isCrypto(symbol) ? num(qty, 6) : num(qty, 3));

export default async function PortfolioPage(props: PageProps<"/portfolios/[id]">) {
  const p = await load((await props.params).id);
  if (!p) notFound();
  const owner = await isOwner();
  const [snapshots, recentOrders, rows, last, problems] = await Promise.all([
    db.select().from(equitySnapshots).where(eq(equitySnapshots.portfolioId, p.id)).orderBy(asc(equitySnapshots.t)),
    db.select().from(orders).where(eq(orders.portfolioId, p.id)).orderBy(desc(orders.createdAt)).limit(50),
    history(db, p.id),
    latestReconciliation(),
    owner ? alerts() : [],
  ]);
  const equity = snapshots.map((s) => ({ t: s.t, v: s.equity }));
  const benchmark = await benchmarkOver(equity, p.expectation?.benchmark?.symbol);
  const { positions, total } = value(p.book, p.marks);
  const gain = (total / p.initialCash - 1) * 100;
  const { realized, dividends, fees } = tally(rows);
  const events = rows.filter((r) => ["split", "dividend", "adjustment"].includes(r.kind)).reverse();
  const items = (last?.items ?? []).filter((i) => i.kind !== "cash" && i.portfolioIds.includes(p.id));
  const e = p.expectation;
  const days = equity.length ? (equity.at(-1)!.t - equity[0].t) / DAY : 0;

  return (
    <article className="space-y-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-sans text-2xl text-ink tracking-tight" style={{ fontStretch: "100%" }}>
            {p.name} <span className="text-dim text-base">paper</span>
          </h1>
          <p className="text-2xs text-faint mt-1">
            Deployed {p.createdAt.toISOString().slice(0, 10)} with {money(p.initialCash)},{" "}
            <span className={p.status === "active" ? "text-up" : ""}>{p.status}</span>. It trades the strategy as it was that day.
            {p.strategyId && (
              <>
                {" "}
                <Link href={`/strategies/${p.strategyId}`} className="text-dim hover:text-ink">
                  Strategy page
                </Link>
              </>
            )}
          </p>
        </div>
        <div className="text-right space-y-2">
          <div className="text-2xl text-ink">{money(total)}</div>
          <div className={`text-xs ${tone(gain)}`}>{pct(gain, 2)} since deployment</div>
          {owner && <PortfolioControls id={p.id} status={p.status} />}
        </div>
      </header>

      <Alerts alerts={problems.filter((a) => !a.portfolioId || a.portfolioId === p.id)} />

      <section className="flex flex-wrap items-start justify-between gap-3 text-2xs text-dim">
        <div className="space-y-1 max-w-[80ch]">
          <p>
            {p.lastDecidedT
              ? `Last decided on the ${date(p.lastDecidedT)} close. Stock orders fill at the next open; crypto fills right away.`
              : "Not checked yet. The strategy is checked after each daily close."}
          </p>
          <ReconcileStatusLine last={last} items={items} />
        </div>
        {owner && <RunCycleButton />}
      </section>

      <section className="panel p-4">
        {equity.length >= 2 ? (
          <EquityChart equity={equity} benchmark={benchmark} benchmarkLabel={e?.benchmark?.symbol} height={260} />
        ) : (
          <p className="text-xs text-dim py-8 text-center">
            The equity curve starts after the first market close with this portfolio running.
          </p>
        )}
      </section>

      <section className="grid gap-6 lg:grid-cols-2">
        <div>
          <h2 className="text-dim mb-2">Against its backtest</h2>
          {e ? (
            <>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-dim text-left">
                    <th className="font-normal py-1 pr-4"></th>
                    <th className="font-normal py-1 pr-4 text-right">paper</th>
                    <th className="font-normal py-1 text-right">backtest</th>
                  </tr>
                </thead>
                <tbody>
                  <Row label={`return over ${days} days`} paper={pct(gain, 2)} backtest={days > 0 ? `${pct(pace(e, days), 2)} at its yearly rate` : "—"} />
                  {e.benchmark && (
                    <Row
                      label={`${e.benchmark.symbol}, same period`}
                      paper={benchmark ? pct((benchmark.at(-1)!.v / benchmark[0].v - 1) * 100, 2) : "—"}
                      backtest={`${pct(e.benchmark.metrics.cagr_pct)} a year`}
                    />
                  )}
                  <Row label="max drawdown" paper={equity.length > 1 ? pct(maxDrawdown(equity)) : "—"} backtest={pct(e.metrics.max_drawdown_pct)} />
                  <Row label="a year" paper="—" backtest={pct(e.metrics.cagr_pct)} />
                  <Row label="sharpe" paper="—" backtest={num(e.metrics.sharpe)} />
                </tbody>
              </table>
              <p className="text-2xs text-faint mt-2">
                Backtested {date(e.start)} to {date(e.end)}
                {p.engineVersion ? `, engine ${p.engineVersion}` : ""}
                {p.engineVersion && p.marks?.engineVersion && p.marks.engineVersion !== p.engineVersion ? ` (now trading on ${p.marks.engineVersion})` : ""}.
                {days < 180 ? " Too short a paper record to judge the strategy by." : ""}
              </p>
            </>
          ) : (
            <p className="text-xs text-dim">No backtest was saved with this portfolio.</p>
          )}
        </div>
        <div>
          <h2 className="text-dim mb-2">Profit and loss</h2>
          <table className="w-full text-xs">
            <tbody>
              <Money label="from closed trades" n={realized} />
              <Money label="on open positions" n={positions.reduce((s, x) => s + x.pnl, 0)} />
              <Money label="dividends" n={dividends} />
              <Money label="total" n={total - p.initialCash} />
              <tr className="border-t border-line">
                <td className="py-1 pr-4 text-dim">fees, already taken off above</td>
                <td className="py-1 text-right">{money(fees, 2)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="overflow-x-auto">
        <h2 className="text-dim mb-2">Positions</h2>
        <table className="w-full text-xs">
          {positions.length > 0 && (
            <thead>
              <tr className="text-dim text-left">
                <th className="font-normal py-1 pr-4">symbol</th>
                <th className="font-normal py-1 pr-4">since</th>
                <th className="font-normal py-1 pr-4 text-right">held</th>
                <th className="font-normal py-1 pr-4 text-right">bought at</th>
                <th className="font-normal py-1 pr-4 text-right">last close</th>
                <th className="font-normal py-1 pr-4 text-right">worth</th>
                <th className="font-normal py-1 text-right">profit</th>
              </tr>
            </thead>
          )}
          <tbody>
            {positions.map((x) => (
              <tr key={x.symbol} className="border-t border-line">
                <td className="py-1 pr-4">{x.symbol}</td>
                <td className="py-1 pr-4 text-dim">{date(x.entryT)}</td>
                <td className="py-1 pr-4 text-right">{units(x.symbol, x.qty)}</td>
                <td className="py-1 pr-4 text-right">{num(x.entryPrice)}</td>
                <td className="py-1 pr-4 text-right">{num(x.price)}</td>
                <td className="py-1 pr-4 text-right">{money(x.value, 2)}</td>
                <td className={`py-1 text-right ${tone(x.pnl)}`}>{money(x.pnl, 2)}</td>
              </tr>
            ))}
            <tr className="border-t border-line">
              <td className="py-1 pr-4 text-dim">cash</td>
              <td colSpan={positions.length ? 4 : 1} />
              <td className="py-1 pr-4 text-right">{money(p.book.cash, 2)}</td>
              <td />
            </tr>
          </tbody>
        </table>
      </section>

      <section className="overflow-x-auto">
        <h2 className="text-dim mb-2">Orders</h2>
        {recentOrders.length === 0 ? (
          <p className="text-xs text-dim">No orders yet. The strategy is checked after each market close.</p>
        ) : (
          <table className="w-full text-xs">
            <tbody>
              {recentOrders.map((o) => (
                <tr key={o.id} className="border-t border-line align-top">
                  <td className="py-1 pr-4 text-dim">{date(o.decidedT)}</td>
                  <td className={`py-1 pr-4 ${o.side === "buy" ? "text-up" : "text-down"}`}>{o.side}</td>
                  <td className="py-1 pr-4">{o.symbol}</td>
                  <td className="py-1 pr-4 text-right">
                    {o.fillPrice ? `${units(o.symbol, o.fillQty)} at ${num(o.fillPrice)}` : ""}
                    {o.status !== "filled" && <span className="text-dim"> {o.status}</span>}
                  </td>
                  <td className="py-1 text-dim">
                    {o.reason}
                    {o.error && <span className="block text-2xs text-amber">{o.error}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {events.length > 0 && (
        <section className="overflow-x-auto">
          <h2 className="text-dim mb-2">Splits, dividends and corrections</h2>
          <table className="w-full text-xs">
            <tbody>
              {events.map((r) => (
                <tr key={r.id} className="border-t border-line align-top">
                  <td className="py-1 pr-4 text-dim">{date(r.t)}</td>
                  <td className="py-1 pr-4">{r.kind}</td>
                  <td className="py-1 pr-4">{r.symbol}</td>
                  <td className="py-1 pr-4 text-right">{r.cash ? money(r.cash, 2) : `${r.qty > 0 ? "+" : ""}${Number(r.qty.toFixed(9))}`}</td>
                  <td className="py-1 text-dim">{r.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </article>
  );
}

function Row({ label, paper, backtest }: { label: string; paper: string; backtest: string }) {
  return (
    <tr className="border-t border-line">
      <td className="py-1 pr-4 text-dim">{label}</td>
      <td className="py-1 pr-4 text-right">{paper}</td>
      <td className="py-1 text-right">{backtest}</td>
    </tr>
  );
}

function Money({ label, n }: { label: string; n: number }) {
  return (
    <tr className="border-t border-line">
      <td className="py-1 pr-4 text-dim">{label}</td>
      <td className={`py-1 text-right ${tone(n)}`}>{money(n, 2)}</td>
    </tr>
  );
}
