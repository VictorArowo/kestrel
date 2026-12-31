// Keeps the public tester from being used to overload a small server. In memory, because there's
// one web process; a restart forgetting it does no harm.

type Bucket = { left: number; at: number };

/** Allows `burst` calls at once and `perMinute` after that, for each caller. */
export function rateLimit(burst: number, perMinute: number, now: () => number = Date.now) {
  const buckets = new Map<string, Bucket>();
  return (caller: string): boolean => {
    const t = now();
    // Forget callers whose allowance has refilled, so the map can't grow without end.
    if (buckets.size > 5_000) for (const [k, b] of buckets) if (t - b.at > (burst / perMinute) * 60_000) buckets.delete(k);
    if (buckets.size > 50_000) return false;
    const b = buckets.get(caller) ?? { left: burst, at: t };
    b.left = Math.min(burst, b.left + ((t - b.at) / 60_000) * perMinute);
    b.at = t;
    buckets.set(caller, b);
    if (b.left < 1) return false;
    b.left -= 1;
    return true;
  };
}

/** Runs at most `max` at a time, and turns the rest away once `queue` are waiting. */
export function gate(max: number, queue: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T | "busy"> => {
    if (running >= max) {
      if (waiting.length >= queue) return "busy";
      await new Promise<void>((go) => waiting.push(go));
    } else running++;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

/** Remembers the last `max` answers until the key changes. */
export function lru<T>(max: number) {
  const kept = new Map<string, T>();
  return {
    get(key: string): T | undefined {
      const hit = kept.get(key);
      if (hit !== undefined) {
        kept.delete(key);
        kept.set(key, hit);
      }
      return hit;
    },
    set(key: string, value: T) {
      kept.set(key, value);
      if (kept.size > max) kept.delete(kept.keys().next().value!);
    },
  };
}
