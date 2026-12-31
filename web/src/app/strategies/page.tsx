import { desc, eq } from "drizzle-orm";
import { db, strategies, strategyResearch } from "@/db";
import { StrategyTable } from "@/components/strategy-table";
import { isOwner } from "@/lib/owner";

export const dynamic = "force-dynamic";
export const metadata = { title: "Strategies" };

export default async function Strategies() {
  const owner = await isOwner();
  const rows = await db
    .select({ strategy: strategies, report: strategyResearch.report })
    .from(strategies)
    .leftJoin(strategyResearch, eq(strategyResearch.strategyId, strategies.id))
    .where(owner ? undefined : eq(strategies.public, true))
    .orderBy(desc(strategies.createdAt))
    .limit(200);
  return (
    <div>
      <h1 className="text-dim mb-1">Strategies</h1>
      <p className="text-2xs text-faint mb-4">Every idea that was tested, and whether it held up on data nobody had looked at. Returns include slippage and fees.</p>
      <StrategyTable rows={rows} />
    </div>
  );
}
