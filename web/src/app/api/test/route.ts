// Tests a strategy for anyone, signed in or not. It costs no AI and writes nothing. The visitor
// picks a recipe and values; the rules are built here, so nothing else can be run.

import { downsample, engine, EngineError } from "@/lib/engine";
import { gate, lru, rateLimit } from "@/lib/limits";
import { describe, isTicker, readValues, recipeOf, split } from "@/lib/recipes";
import type { TestResult } from "@/lib/test-result";

const allow = rateLimit(20, 20);
/**
 * Symbols nobody has asked for yet have to be downloaded, from an allowance paper trading shares.
 * This is for all visitors together.
 */
const allowNew = rateLimit(20, 30);
const fetched = lru<true>(5_000);
const slot = gate(2, 10);
const answers = lru<TestResult>(300);
/** Well-known symbols, mostly on disk already. Fixed when the engine is built. */
let catalog: Set<string> | null = null;

const no = (error: string, status: number) => Response.json({ error }, { status });

export async function POST(request: Request) {
  // Caddy is the only way in and sets this; its last entry is the address it saw.
  const caller = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "local";
  if (!allow(caller)) return no("That's a lot of tests. Wait a minute and try again.", 429);

  const text = await request.text();
  if (text.length > 2_000) return no("That request is too long.", 413);
  let body: { recipe?: unknown; values?: unknown; start?: unknown; tries?: unknown };
  try {
    body = JSON.parse(text) ?? {};
  } catch {
    return no("That request isn't valid JSON.", 400);
  }
  const recipe = recipeOf(String(body.recipe));
  if (!recipe) return no("Pick a strategy to test.", 400);
  const start = String(body.start ?? "");
  if (!/^20\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(start)) return no("Pick a start date.", 400);
  const tries = Math.min(1000, Math.max(1, Math.floor(Number(body.tries) || 1)));

  try {
    catalog ??= new Set((await engine.symbols("", undefined, 1000)).map((s) => s.symbol));
    const known = catalog;
    const given = body.values && typeof body.values === "object" ? (body.values as Record<string, unknown>) : {};
    let values;
    try {
      values = readValues(recipe, given, (s) => known.has(s) || isTicker(s));
    } catch (e) {
      return no((e as Error).message, 400);
    }
    // A new day brings a new bar, so yesterday's answers are out of date.
    const key = JSON.stringify([new Date().toISOString().slice(0, 10), recipe.id, values, start, tries]);
    const hit = answers.get(key);
    if (hit) return Response.json(hit);

    const fresh = split(values.symbol ?? values.symbols).filter((s) => !known.has(s) && !fetched.get(s));
    for (const s of fresh) {
      if (!allowNew("everyone")) return no("Kestrel is busy fetching new symbols. Try again in a minute, or use one like SPY or NVDA.", 503);
      fetched.set(s, true);
    }

    const spec = { name: recipe.name, ...recipe.build(values) };
    const done = await slot(() => engine.claim(spec, start, tries));
    if (done === "busy") return no("Lots of people are testing right now. Try again in a few seconds.", 503);
    const result: TestResult = {
      recipe: recipe.id,
      values,
      asked: start,
      tries,
      sentence: describe(recipe, values),
      result: done.result,
      curves: { strategy: downsample(done.curves.strategy), benchmark: downsample(done.curves.benchmark) },
    };
    answers.set(key, result);
    return Response.json(result);
  } catch (e) {
    // Engine messages about the request are written to be read; anything else stays in the log.
    if (e instanceof EngineError && e.status === 400) return no(e.message, 400);
    console.error("test failed:", e);
    return no("The test couldn't run just now. Try again in a minute.", 502);
  }
}
