import { createClient, type Client } from "@libsql/client";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";
import * as research from "./research";
import * as tables from "./schema";

const schema = { ...tables, ...research };

/**
 * SQLite through libSQL. Locally (and on a server) DATABASE_URL is a file, by default
 * data/kestrel.db at the repo root; it can also point at a hosted Turso database, with
 * DATABASE_AUTH_TOKEN.
 */
export const DATABASE_URL = process.env.DATABASE_URL ?? "file:../data/kestrel.db";

type Db = LibSQLDatabase<typeof schema>;
const globalForDb = globalThis as unknown as { db?: Db };

function connect(): Client {
  // The timeout makes a writer wait for a lock instead of failing. It has to be an option rather
  // than a pragma: the client opens a new connection whenever a transaction is holding one, and a
  // pragma would only reach the first. Foreign keys are on by default in libSQL.
  const client = createClient({ url: DATABASE_URL, authToken: process.env.DATABASE_AUTH_TOKEN, timeout: 2000 });
  // WAL lets the app and the paper trading loop read while the other writes. It's stored in the file.
  if (DATABASE_URL.startsWith("file:")) void client.execute("PRAGMA journal_mode = WAL");
  return client;
}

function instance(): Db {
  // One client per process, reused across hot reloads in development.
  globalForDb.db ??= drizzle(connect(), { schema });
  return globalForDb.db;
}

/**
 * Connects on first use rather than on import, so `next build` can load every route without a
 * database being there.
 */
export const db = new Proxy({} as Db, {
  get(_, prop) {
    const real = instance();
    const value = Reflect.get(real, prop, real);
    return typeof value === "function" ? value.bind(real) : value;
  },
});
export * from "./schema";
export * from "./research";
