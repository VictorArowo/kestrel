import { ownerOnly } from "@/lib/owner";
import { reconcileNow } from "@/paper/cycle";

/** The owner's "Compare with Alpaca" button. `acceptCash` clears a cash difference they've looked into. */
export async function POST(request: Request) {
  const denied = await ownerOnly();
  if (denied) return denied;
  const { acceptCash } = (await request.json().catch(() => ({}))) as { acceptCash?: boolean };
  const result = await reconcileNow({ acceptCash: acceptCash === true });
  if (!result) return Response.json({ error: "a paper trading cycle is running; try again in a minute" }, { status: 409 });
  return Response.json({ status: result.status, error: result.error });
}
