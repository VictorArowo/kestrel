import type { ReconcileItem, ReconcileStatus } from "@/db";
import { ago, num } from "@/lib/format";
import type { Alert } from "@/paper/alerts";
import type { Reconciliation } from "@/paper/reconcile";

const LABEL: Record<ReconcileStatus | "error", { text: string; tone: string }> = {
  ok: { text: "Matches Alpaca", tone: "text-dim" },
  pending: { text: "Matches Alpaca, apart from unfinished orders", tone: "text-dim" },
  repaired: { text: "Corrected to match Alpaca", tone: "text-amber" },
  explained: { text: "Differs from Alpaca for a known reason", tone: "text-amber" },
  mismatch: { text: "Doesn't match Alpaca", tone: "text-down" },
  error: { text: "Couldn't be compared with Alpaca", tone: "text-amber" },
};

const amount = (i: ReconcileItem, n: number) => (i.kind === "position" ? Number(n.toFixed(9)).toString() : `$${num(n)}`);

/** Whether the books agree with the account, and every item that doesn't. */
export function ReconcileStatusLine({ last, items }: { last: Reconciliation | undefined; items: ReconcileItem[] }) {
  if (!last) return <p className="text-2xs text-faint">Not compared with Alpaca yet.</p>;
  const order: ReconcileStatus[] = ["mismatch", "explained", "repaired", "pending", "ok"];
  const status = last.status === "error" ? "error" : (order.find((s) => items.some((i) => i.status === s)) ?? "ok");
  const { text, tone } = LABEL[status];
  return (
    <div className="text-2xs">
      <p className={tone}>
        {text}, checked {ago(last.createdAt)}.
      </p>
      <ul className="mt-1 space-y-1 text-dim">
        {items
          .filter((i) => i.status !== "ok")
          .map((i) => (
            <li key={`${i.kind}${i.name}`}>
              <span className="text-ink">{i.name}</span>: books {amount(i, i.book)}, {i.kind === "book" ? "ledger" : "Alpaca"} {amount(i, i.alpaca)}. {i.note}
            </li>
          ))}
      </ul>
    </div>
  );
}

export function Alerts({ alerts }: { alerts: Alert[] }) {
  if (!alerts.length) return null;
  return (
    <section role="alert" className="panel p-4 border-l-2 border-l-amber">
      <h2 className="text-amber text-xs mb-2">Needs a look</h2>
      <ul className="space-y-1 text-xs text-dim">
        {alerts.map((a, i) => (
          <li key={i}>{a.message}</li>
        ))}
      </ul>
    </section>
  );
}
