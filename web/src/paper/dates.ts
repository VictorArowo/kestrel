export const DAY = 86_400;

export const isCrypto = (symbol: string) => symbol.includes("/");

/** Midnight UTC, in unix seconds, of a YYYY-MM-DD date. */
export const dayStart = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000;

export const isoDate = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

const newYork = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });

/** The calendar date in New York, YYYY-MM-DD. */
export const newYorkDate = (at: Date) => newYork.format(at);

/**
 * The bar a moment belongs to, as midnight UTC in unix seconds: the New York date for stocks and
 * the UTC date for crypto, matching the engine's bars.
 */
export function tradingDate(symbol: string, at: Date): number {
  return dayStart(isCrypto(symbol) ? at.toISOString().slice(0, 10) : newYorkDate(at));
}

/** The moment a wall-clock time (HH:MM) happens in New York on a date. */
export function newYorkTime(date: string, hhmm: string): Date {
  // New York is UTC-4 or UTC-5; the right guess reads back as the time asked for.
  const summer = new Date(`${date}T${hhmm}:00-04:00`);
  const back = summer.toLocaleTimeString("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" });
  return back === hhmm ? summer : new Date(`${date}T${hhmm}:00-05:00`);
}
