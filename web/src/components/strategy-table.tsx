import Link from "next/link";
import type { strategies } from "@/db";
import { num, pct, tone } from "@/lib/format";
import type { ResearchReport } from "@/lib/research";
import { Standing } from "./research";

export type StrategyRow = { strategy: typeof strategies.$inferSelect; report: ResearchReport | null };

export function StrategyTable({ rows }: { rows: StrategyRow[] }) {
  if (rows.length === 0) {
    return <p className="text-xs text-dim">No saved strategies yet. Describe an idea on the home page and the agent will test it.</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="text-dim text-left">
            <th className="font-normal py-1.5 pr-4">strategy</th>
            <th className="font-normal py-1.5 pr-4">verdict</th>
            <th className="font-normal py-1.5 pr-4 text-right" title="Annualised return over the research period">
              research a year
            </th>
            <th className="font-normal py-1.5 pr-4 text-right" title="The better of the market and equal weight over the same period">
              to beat
            </th>
            <th className="font-normal py-1.5 pr-4 text-right" title="Annualised return on the locked final window">
              final test a year
            </th>
            <th className="font-normal py-1.5 pr-4 text-right">to beat</th>
            <th className="font-normal py-1.5 pr-4 text-right" title="Over the research period">
              sharpe
            </th>
            <th className="font-normal py-1.5 text-right" title="How many variants of the idea were tried">
              tried
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ strategy: s, report }) => {
            const research = s.backtest;
            const final = report?.record?.final;
            return (
              <tr key={s.id} className="border-t border-line hover:bg-panel">
                <td className="py-1.5 pr-4">
                  <Link href={`/strategies/${s.id}`} className="text-ink hover:text-amber">
                    {s.name}
                  </Link>
                  <div className="text-2xs text-faint truncate max-w-[36ch]">{s.spec.universe.symbols.join(" ")}</div>
                </td>
                <td className="py-1.5 pr-4">
                  <Standing report={report} />
                </td>
                <td className={`py-1.5 pr-4 text-right ${tone(research.metrics.cagr_pct)}`}>
                  {pct(research.metrics.cagr_pct)}
                  {!report && (
                    <span className="text-faint" title="Covers the whole period: this was tested before a final window was held back">
                      *
                    </span>
                  )}
                </td>
                <td className="py-1.5 pr-4 text-right text-dim">{toBeat(research)}</td>
                <td className={`py-1.5 pr-4 text-right ${tone(final?.metrics.cagr_pct)}`}>{pct(final?.metrics.cagr_pct)}</td>
                <td className="py-1.5 pr-4 text-right text-dim">{final ? toBeat(final) : "—"}</td>
                <td className="py-1.5 pr-4 text-right">{num(research.metrics.sharpe)}</td>
                <td className="py-1.5 text-right">{report?.trials ?? "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.some((r) => !r.report) && (
        <p className="text-2xs text-faint mt-2">* Tested before the locked final test existed, so this covers the whole period and has no verdict.</p>
      )}
    </div>
  );
}

function toBeat(b: Pick<StrategyRow["strategy"]["backtest"], "benchmark" | "equal_weight">) {
  const [best] = [b.benchmark, b.equal_weight].filter((x) => x != null).sort((x, y) => y.metrics.cagr_pct - x.metrics.cagr_pct);
  return best ? <span title={best.symbol}>{pct(best.metrics.cagr_pct)}</span> : "—";
}
