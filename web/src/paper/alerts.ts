// What a person should look at. Worked out from the database each time it's asked for, so it still
// answers when the loop is what has stopped.

import { and, desc, eq, gt, inArray, isNotNull } from "drizzle-orm";
import { db, orders, paperRuns, portfolios } from "@/db";
import { ago } from "@/lib/format";
import { isStuck, UNFINISHED } from "./orders";
import { latestReconciliation } from "./reconcile";

export type Alert = {
  kind: "loop" | "stuck" | "failed" | "mismatch" | "error";
  message: string;
  /** Unset when it concerns the whole account. */
  portfolioId?: string;
};

/** The loop runs every 15 minutes. */
const LOOP_LATE_HOURS = 1;
const FAILED_FOR_DAYS = 3;
const HOUR = 3_600_000;

export async function alerts(now = Date.now()): Promise<Alert[]> {
  const out: Alert[] = [];
  const active = await db.select({ id: portfolios.id }).from(portfolios).where(eq(portfolios.status, "active")).limit(1);
  const run = await db.query.paperRuns.findFirst({ where: isNotNull(paperRuns.finishedAt), orderBy: desc(paperRuns.id) });
  if (active.length && (!run || now - run.finishedAt!.getTime() > LOOP_LATE_HOURS * HOUR)) {
    out.push({ kind: "loop", message: run ? `The paper trading loop last finished ${ago(run.finishedAt!)}; it should run every 15 minutes.` : "The paper trading loop has never finished a run." });
  }
  for (const e of run?.report?.errors ?? []) out.push({ kind: "error", message: `Last run: ${e}` });

  const unfinished = await db.select().from(orders).where(inArray(orders.status, [...UNFINISHED]));
  for (const o of unfinished.filter((o) => isStuck(o, now))) {
    out.push({
      kind: "stuck",
      portfolioId: o.portfolioId,
      message: `The ${o.side} order for ${o.symbol} from ${ago(o.createdAt)} is still ${o.status}, so ${o.symbol} isn't trading.${o.error ? ` ${o.error}` : ""}`,
    });
  }

  const failed = await db
    .select()
    .from(orders)
    .where(and(inArray(orders.status, ["rejected", "expired", "canceled", "partial"]), gt(orders.createdAt, new Date(now - FAILED_FOR_DAYS * 24 * HOUR))));
  for (const o of failed) {
    out.push({ kind: "failed", portfolioId: o.portfolioId, message: `The ${o.side} order for ${o.symbol} was ${o.status === "partial" ? "only partly filled" : o.status}: ${o.error ?? "no reason given"}` });
  }

  const last = await latestReconciliation();
  if (last?.status === "error") out.push({ kind: "mismatch", message: `The books couldn't be compared with Alpaca: ${last.error}` });
  for (const i of last?.items.filter((i) => i.status === "mismatch") ?? []) {
    const portfolioId = i.portfolioIds.length === 1 && i.kind !== "cash" ? i.portfolioIds[0] : undefined;
    out.push({ kind: "mismatch", portfolioId, message: `${i.name}: ${i.note ?? "the books and Alpaca disagree."}` });
  }
  return out;
}
