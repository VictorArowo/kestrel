import Link from "next/link";
import { desc, eq } from "drizzle-orm";
import { conversations, db, strategies, strategyResearch } from "@/db";
import { NewStrategy } from "@/components/new-strategy";
import { Tester } from "@/components/tester";
import { StrategyTable } from "@/components/strategy-table";
import { tally } from "@/lib/claims";
import { ago } from "@/lib/format";
import { isOwner } from "@/lib/owner";

export const dynamic = "force-dynamic";

export default async function Home() {
  const owner = await isOwner();
  const [recentStrategies, recentChats] = await Promise.all([
    db
      .select({ strategy: strategies, report: strategyResearch.report })
      .from(strategies)
      .leftJoin(strategyResearch, eq(strategyResearch.strategyId, strategies.id))
      .where(owner ? undefined : eq(strategies.public, true))
      .orderBy(desc(strategies.createdAt))
      .limit(8),
    db
      .select({ id: conversations.id, title: conversations.title, updatedAt: conversations.updatedAt })
      .from(conversations)
      .where(owner ? undefined : eq(conversations.public, true))
      .orderBy(desc(conversations.updatedAt))
      .limit(6),
  ]);

  return (
    <div className="space-y-12">
      <section className="pt-6">
        <h1 className="font-sans text-3xl sm:text-4xl leading-tight text-ink tracking-tight mb-2" style={{ fontStretch: "100%" }}>
          Does that trading strategy actually work?
        </h1>
        <p className="prose-agent !text-base text-dim mb-6">
          Fill in the blanks. Kestrel runs it on real prices and tells you whether it beat simply holding, or just got lucky.
        </p>
        <Tester lead />
      </section>

      <Link href="/claims" className="panel block p-4 hover:border-line-strong group">
        <p className="font-sans text-lg text-ink" style={{ fontStretch: "100%" }}>
          {tally.total} famous trading strategies. {tally.heldUp === 0 ? "None" : tally.heldUp} held up.
        </p>
        <p className="text-xs text-dim mt-1">
          The golden cross, RSI, sell in May and others, tested on the years after they were published.{" "}
          <span className="text-amber group-hover:underline">See the results</span>
        </p>
      </Link>

      <section className="max-w-[860px]">
        <h2 className="text-dim mb-1">Research an idea of your own</h2>
        <p className="text-xs text-dim mb-4 max-w-[70ch]">
          Describe it in plain English. An AI agent turns it into rules and researches them, but the most recent prices stay locked for one
          final test, and fixed rules give the verdict.
          {!owner && " Only the owner can run the agent, because each session costs money. These are recordings:"}
        </p>
        {owner ? (
          <NewStrategy />
        ) : (
          <ul className="space-y-1.5">
            {recentChats.map((c) => (
              <li key={c.id}>
                <Link href={`/chat/${c.id}`} className="font-sans text-ink hover:text-amber flex gap-2" style={{ fontStretch: "100%" }}>
                  <span className="text-amber font-mono" aria-hidden>
                    ▸
                  </span>
                  {c.title}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <div className="flex items-baseline justify-between mb-2">
          <h2 className="text-dim">Recent strategies</h2>
          <Link href="/strategies" className="text-2xs text-dim hover:text-ink">
            all strategies
          </Link>
        </div>
        <StrategyTable rows={recentStrategies} />
      </section>

      {owner && recentChats.length > 0 && (
        <section>
          <h2 className="text-dim mb-2">Recent chats</h2>
          <ul className="text-xs">
            {recentChats.map((c) => (
              <li key={c.id} className="border-t border-line py-1.5 flex gap-4">
                <Link href={`/chat/${c.id}`} className="text-ink hover:text-amber truncate font-sans" style={{ fontStretch: "100%" }}>
                  {c.title}
                </Link>
                <span className="ml-auto text-faint whitespace-nowrap">{ago(c.updatedAt)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
