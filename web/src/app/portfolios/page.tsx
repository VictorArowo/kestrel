import Link from "next/link";
import { desc, eq } from "drizzle-orm";
import { db, portfolios, strategies } from "@/db";
import { money, pct, tone } from "@/lib/format";
import { ReconcileButton, RunCycleButton } from "@/components/portfolio-controls";
import { Alerts, ReconcileStatusLine } from "@/components/portfolio-status";
import { isOwner } from "@/lib/owner";
import { alerts } from "@/paper/alerts";
import { value } from "@/paper/performance";
import { latestReconciliation } from "@/paper/reconcile";

export const dynamic = "force-dynamic";
export const metadata = { title: "Portfolios" };

export default async function Portfolios() {
  const owner = await isOwner();
  // Visitors see portfolios whose strategy is public; one whose strategy is gone is the owner's.
  const rows = await db
    .select({ p: portfolios })
    .from(portfolios)
    .leftJoin(strategies, eq(portfolios.strategyId, strategies.id))
    .where(owner ? undefined : eq(strategies.public, true))
    .orderBy(desc(portfolios.createdAt));
  const [problems, last] = owner ? await Promise.all([alerts(), latestReconciliation()]) : [[], undefined];
  const cashDiffers = !!last?.items.some((i) => i.kind === "cash" && (i.status === "mismatch" || i.status === "explained"));
  return (
    <div>
      <h1 className="text-dim mb-1">Paper portfolios</h1>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <p className="text-2xs text-faint">Simulated money on Alpaca&apos;s paper account. Each portfolio trades one strategy after every close.</p>
        {owner && <RunCycleButton />}
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-dim">
          Nothing is paper trading yet. Open a <Link href="/strategies" className="text-amber">strategy</Link> and choose Paper trade.
        </p>
      ) : (
        <table className="w-full text-xs">
          <thead>
            <tr className="text-dim text-left">
              <th className="font-normal py-1.5 pr-4">portfolio</th>
              <th className="font-normal py-1.5 pr-4">status</th>
              <th className="font-normal py-1.5 pr-4 text-right">started with</th>
              <th className="font-normal py-1.5 pr-4 text-right">worth</th>
              <th className="font-normal py-1.5 pr-4 text-right">return</th>
              <th className="font-normal py-1.5 pr-4 text-right">cash</th>
              <th className="font-normal py-1.5 text-right">positions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ p }) => {
              const { total } = value(p.book, p.marks);
              const gain = (total / p.initialCash - 1) * 100;
              return (
              <tr key={p.id} className="border-t border-line">
                <td className="py-1.5 pr-4">
                  <Link href={`/portfolios/${p.id}`} className="text-ink hover:text-amber">
                    {p.name}
                  </Link>
                </td>
                <td className={`py-1.5 pr-4 ${p.status === "active" ? "text-up" : "text-dim"}`}>{p.status}</td>
                <td className="py-1.5 pr-4 text-right">{money(p.initialCash)}</td>
                <td className="py-1.5 pr-4 text-right">{money(total)}</td>
                <td className={`py-1.5 pr-4 text-right ${tone(gain)}`}>{pct(gain, 2)}</td>
                <td className="py-1.5 pr-4 text-right">{money(p.book.cash)}</td>
                <td className="py-1.5 text-right">{Object.keys(p.book.positions).length}</td>
              </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {owner && rows.length > 0 && (
        <div className="mt-8 space-y-4">
          <Alerts alerts={problems} />
          <div className="flex flex-wrap items-start justify-between gap-3">
            <ReconcileStatusLine last={last} items={last?.items ?? []} />
            <ReconcileButton cashDiffers={cashDiffers} />
          </div>
        </div>
      )}
    </div>
  );
}
