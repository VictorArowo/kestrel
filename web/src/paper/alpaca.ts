// A small client for Alpaca's paper trading API. Kestrel only ever talks to the paper endpoint.

const PAPER_URL = "https://paper-api.alpaca.markets";
const TIMEOUT_MS = 15_000;

export type AlpacaOrder = {
  id: string;
  client_order_id: string;
  symbol: string;
  side: "buy" | "sell";
  status: string;
  qty: string | null;
  notional: string | null;
  filled_qty: string;
  filled_avg_price: string | null;
  filled_at: string | null;
  updated_at?: string | null;
  /** The order that took this one's place, if someone replaced it. */
  replaced_by?: string | null;
};

export type AlpacaPosition = { symbol: string; qty: string; asset_class?: string };

/**
 * What an error says about the request, which is what decides whether to send it again:
 * - `refused`: Alpaca understood and said no. Nothing happened, and asking again won't help.
 * - `retry`: turned away before being looked at (rate limit, bad keys). Nothing happened.
 * - `unknown`: a timeout, a dropped connection, a server error or a garbled reply. It may have
 *   gone through.
 */
export type Outcome = "refused" | "retry" | "unknown";

export class AlpacaError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly outcome: Outcome,
  ) {
    super(message);
  }

  /** Alpaca already has an order with this client id: an earlier attempt got through. */
  get duplicate(): boolean {
    return this.outcome === "refused" && /client_order_id must be unique/i.test(this.message);
  }
}

async function call<T extends object>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const key = process.env.APCA_API_KEY_ID;
  const secret = process.env.APCA_API_SECRET_KEY;
  if (!key || !secret) {
    throw new AlpacaError("paper trading needs APCA_API_KEY_ID and APCA_API_SECRET_KEY in .env", 401, "retry");
  }
  let status = 0;
  let text: string;
  try {
    const res = await fetch(`${PAPER_URL}${path}`, {
      method: init?.method ?? "GET",
      headers: {
        "APCA-API-KEY-ID": key,
        "APCA-API-SECRET-KEY": secret,
        ...(init?.body ? { "content-type": "application/json" } : {}),
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = res.status;
    text = await res.text();
  } catch (e) {
    const why = (e as Error).name === "TimeoutError" ? `no answer in ${TIMEOUT_MS / 1000}s` : (e as Error).message;
    throw new AlpacaError(`couldn't reach Alpaca: ${why}`, status, "unknown");
  }
  let body: { message?: string } | null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const parsed = body !== null && typeof body === "object";
  if (status >= 200 && status < 300 && parsed) return body as T;
  const message = body?.message ?? `Alpaca returned ${status}${parsed ? "" : " with a reply that isn't JSON"}`;
  if (status === 429 || status === 401) throw new AlpacaError(message, status, "retry");
  const definite = status >= 400 && status < 500 && status !== 408 && parsed;
  throw new AlpacaError(message, status, definite ? "refused" : "unknown");
}

/** Units as Alpaca takes them: up to nine decimals, without trailing zeros. */
export const units = (qty: number) => qty.toFixed(9).replace(/\.?0+$/, "");

export const alpaca = {
  account: () => call<{ status: string; cash: string; buying_power: string; equity: string }>("/v2/account"),
  positions: () => call<AlpacaPosition[]>("/v2/positions"),
  getOrder: (id: string) => call<AlpacaOrder>(`/v2/orders/${id}`),
  /** The order we sent under this id, or null if Alpaca never got it. */
  findOrder: async (clientOrderId: string): Promise<AlpacaOrder | null> => {
    try {
      return await call<AlpacaOrder>(`/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`);
    } catch (e) {
      if (e instanceof AlpacaError && e.status === 404 && e.outcome === "refused") return null;
      throw e;
    }
  },
  /** Trading sessions in a period, both ends included. Times are New York wall-clock. */
  calendar: (start: string, end: string) =>
    call<{ date: string; open: string; close: string }[]>(`/v2/calendar?start=${start}&end=${end}`),
  /**
   * A market order. Stocks use `day`, which Alpaca queues for the next regular open when the
   * market is closed; crypto trades around the clock and uses `gtc`.
   */
  submit: async (o: { clientOrderId: string; symbol: string; side: "buy" | "sell"; qty?: number | null; notional?: number | null }) => {
    const sent = await call<AlpacaOrder>("/v2/orders", {
      method: "POST",
      body: {
        symbol: o.symbol,
        side: o.side,
        type: "market",
        time_in_force: o.symbol.includes("/") ? "gtc" : "day",
        client_order_id: o.clientOrderId,
        ...(o.notional != null ? { notional: o.notional.toFixed(2) } : { qty: units(o.qty!) }),
      },
    });
    if (!sent.id) throw new AlpacaError("Alpaca took the order but didn't say its id", 200, "unknown");
    return sent;
  },
};
