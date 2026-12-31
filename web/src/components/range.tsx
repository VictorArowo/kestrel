import { pct } from "@/lib/format";

/** An estimate with its 95% range, on a scale from `min` to `max` with zero marked. */
export function Range({ low, mid, high, min, max }: { low: number; mid: number; high: number; min: number; max: number }) {
  const at = (x: number) => ((x - min) / (max - min)) * 100;
  return (
    <div className="flex items-center gap-4">
      <svg className="flex-1 h-5 min-w-0" role="img" aria-label={`${pct(mid)} a year, somewhere between ${pct(low)} and ${pct(high)}`}>
        <line x1={`${at(0)}%`} x2={`${at(0)}%`} y1="0" y2="20" stroke="var(--color-dim)" strokeWidth="1" strokeDasharray="2 2" />
        <line x1={`${at(low)}%`} x2={`${at(high)}%`} y1="10" y2="10" stroke="var(--color-series-strategy)" strokeWidth="2" opacity="0.55" />
        <circle cx={`${at(mid)}%`} cy="10" r="4" fill="var(--color-series-strategy)" />
      </svg>
      <span className="w-14 text-right text-xs text-ink">{pct(mid)}</span>
    </div>
  );
}
