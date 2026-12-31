import { createHash, timingSafeEqual } from "node:crypto";
import { ownerOnly } from "@/lib/owner";
import { runCycle } from "@/paper/cycle";

const hash = (s: string) => createHash("sha256").update(s).digest();

/**
 * The paper trading loop (the `paper` container) calls this with the CRON_SECRET bearer token.
 * Without a secret on the server, nobody can.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const got = request.headers.get("authorization") ?? "";
  if (!secret || !timingSafeEqual(hash(got), hash(`Bearer ${secret}`))) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  return Response.json(await runCycle());
}

/** The owner's "Run paper trading now" button. */
export async function POST() {
  const denied = await ownerOnly();
  if (denied) return denied;
  return Response.json(await runCycle());
}
