import { alerts } from "@/paper/alerts";

export const dynamic = "force-dynamic";

/** For an uptime monitor: 503 when something needs a person. Public, so it only says how many. */
export async function GET() {
  const n = (await alerts()).length;
  return Response.json({ ok: n === 0, alerts: n }, { status: n === 0 ? 200 : 503 });
}
