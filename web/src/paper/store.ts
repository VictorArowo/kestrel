// Database plumbing for the paper loop: transactions that survive a busy database, and the lease
// that keeps cycles from overlapping.

import { randomUUID } from "node:crypto";
import { and, eq, lt } from "drizzle-orm";
import { db, leases } from "@/db";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function isBusy(e: unknown): boolean {
  for (let x = e as { code?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) {
    if (typeof x.code === "string" && x.code.startsWith("SQLITE_BUSY")) return true;
  }
  return false;
}

/**
 * Runs `fn` in a write transaction. It takes the write lock up front, so what it reads can't
 * change before it writes. If another writer holds the lock, nothing has run yet and we try again.
 */
export async function transact<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(fn);
    } catch (e) {
      if (attempt >= 4 || !isBusy(e)) throw e;
      await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
    }
  }
}

const LEASE = "paper-cycle";
/**
 * How long a crashed cycle blocks the next. Every call the loop makes times out sooner than this,
 * and the lease is renewed before each one, so a live cycle never loses it.
 */
export const LEASE_SECONDS = 180;

export class LeaseLost extends Error {
  constructor() {
    super("another cycle took over");
  }
}

export type Lease = {
  /** Extends the lease. Throws `LeaseLost` if another cycle has it, so this one stops. */
  renew: () => Promise<void>;
  release: () => Promise<void>;
};

const expiry = () => new Date(Date.now() + LEASE_SECONDS * 1000);

/** Takes the lease if nobody holds it or its holder let it expire (a crashed cycle). */
export async function acquire(): Promise<Lease | null> {
  const holder = randomUUID();
  const expiresAt = expiry();
  const rows = await db
    .insert(leases)
    .values({ name: LEASE, holder, expiresAt })
    .onConflictDoUpdate({ target: leases.name, set: { holder, expiresAt }, setWhere: lt(leases.expiresAt, new Date()) })
    .returning({ holder: leases.holder });
  if (rows[0]?.holder !== holder) return null;
  const mine = and(eq(leases.name, LEASE), eq(leases.holder, holder));
  return {
    renew: async () => {
      const kept = await db.update(leases).set({ expiresAt: expiry() }).where(mine).returning({ holder: leases.holder });
      if (!kept.length) throw new LeaseLost();
    },
    release: async () => {
      await db.delete(leases).where(mine);
    },
  };
}
