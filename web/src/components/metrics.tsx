import type { Metrics } from "@/lib/engine";
import { money, num, pct, tone } from "@/lib/format";

/** Strategy against benchmark, row by row. Good or bad is judged per row, not by colour alone. */
export function MetricTable({
  metrics,
  benchmark,
  benchmarkLabel = "benchmark",
  equalWeight,
  compact = false,
}: {
  metrics: Metrics;
  benchmark?: Metrics | null;
  benchmarkLabel?: string;
  /** The strategy's own symbols held equally. */
  equalWeight?: Metrics | null;
  compact?: boolean;
}) {
  const rows: [string, (m: Metrics) => string, (m: Metrics) => number | null][] = [
    ["total return", (m) => pct(m.total_return_pct), (m) => m.total_return_pct],
    ["annualised", (m) => pct(m.cagr_pct), (m) => m.cagr_pct],
    ["sharpe", (m) => num(m.sharpe), () => null],
    ["max drawdown", (m) => pct(m.max_drawdown_pct), (m) => m.max_drawdown_pct],
  ];
  if (!compact) rows.push(["volatility", (m) => pct(m.volatility_pct, 1, false), () => null]);

  const gap = equalWeight ? "pr-2.5 sm:pr-4" : "pr-4";
  return (
    <div className="overflow-x-auto">
      <table className={`w-full text-2xs whitespace-nowrap ${equalWeight ? "" : "sm:text-xs"}`}>
        <thead>
          <tr className="text-dim text-left">
            <th className={`font-normal py-1 ${gap}`}></th>
            <th className={`font-normal py-1 text-right ${gap}`}>strategy</th>
            {benchmark && <th className={`font-normal py-1 text-right ${equalWeight ? gap : ""}`}>{benchmarkLabel}</th>}
            {equalWeight && (
              <th className="font-normal py-1 text-right" title="The strategy's own symbols held in equal weights">
                equal wt
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, fmt, signed]) => (
            <tr key={label} className="border-t border-line">
              <td className={`py-1 text-dim ${gap}`}>{label}</td>
              <td className={`py-1 text-right ${gap} ${tone(signed(metrics))}`}>{fmt(metrics)}</td>
              {benchmark && <td className={`py-1 text-right ${equalWeight ? gap : ""} ${tone(signed(benchmark))}`}>{fmt(benchmark)}</td>}
              {equalWeight && <td className={`py-1 text-right ${tone(signed(equalWeight))}`}>{fmt(equalWeight)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Facts about the strategy's own trading, which have no benchmark equivalent. */
export function TradeStats({ metrics }: { metrics: Metrics }) {
  const items = [
    ["completed trades", String(metrics.trades)],
    ["win rate", pct(metrics.win_rate_pct, 0, false)],
    ["avg trade", pct(metrics.avg_trade_pct, 2)],
    ["profit factor", num(metrics.profit_factor)],
    ["time invested", pct(metrics.exposure_pct, 0, false)],
  ];
  if (metrics.open_positions != null) items.push(["still open", `${metrics.open_positions} (${money(metrics.open_pnl)})`]);
  return (
    <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-x-4 gap-y-2 text-2xs sm:text-xs">
      {items.map(([k, v]) => (
        <div key={k}>
          <dt className="text-dim">{k}</dt>
          <dd className="text-ink">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
