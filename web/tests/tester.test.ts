import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { gate, lru, rateLimit } from "@/lib/limits";
import { defaults, describe, linkTo, readValues, RECIPES, recipeOf } from "@/lib/recipes";

const known = (s: string) => ["SPY", "QQQ", "NVDA", "BTC/USD", ..."XLB XLE XLF XLI XLK XLP XLU XLV XLY".split(" ")].includes(s);
const points = Array.from({ length: 900 }, (_, i) => ({ t: 1.6e9 + i * 86_400, v: 1 + i / 900 }));
const outcome = { outcome: "cant_tell", start: 1.6e9, end: 1.7e9, fills: 50 };

type Sent = { strategy: { rules: unknown[]; universe: { symbols: string[] } }; start: string; tries: number };
const realFetch = globalThis.fetch;
let sent: Sent[] = [];
let reply: () => Response | Promise<Response>;
beforeEach(() => {
  sent = [];
  reply = () => Response.json({ description: [], result: outcome, curves: { strategy: points, benchmark: points } });
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    if (url.pathname === "/v1/symbols") return Response.json({ symbols: ["SPY", "QQQ", "NVDA", "BTC/USD"].map((symbol) => ({ symbol })) });
    assert.equal(url.pathname, "/v1/claim", "the public route may only call the claim endpoint");
    sent.push(JSON.parse(String(init.body)));
    return reply();
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

let caller = 0;
async function post(body: unknown, from = `10.0.0.${++caller}`) {
  const { POST } = await import("@/app/api/test/route");
  const res = await POST(
    new Request("http://x/api/test", { method: "POST", headers: { "x-forwarded-for": from }, body: typeof body === "string" ? body : JSON.stringify(body) }),
  );
  return { status: res.status, body: await res.json() };
}
const golden = (values: Record<string, unknown> = {}, more = {}) => ({ recipe: "golden-cross", values, start: "2018-01-01", tries: 1, ...more });

test("every recipe works as it comes, and reads as a sentence", () => {
  for (const r of RECIPES) {
    const v = readValues(r, defaults(r), known);
    assert.ok(r.build(v).rules.length > 0, r.id);
    assert.doesNotMatch(describe(r, v), /[{}]|undefined/, r.id);
    assert.equal(new URL(linkTo(r, v, "2020-01-01"), "http://x").searchParams.get("s"), r.id);
  }
});

test("anyone can test a strategy", async () => {
  const r = await post(golden({ symbol: "nvda", fast: 20 }));
  assert.equal(r.status, 200);
  assert.equal(r.body.sentence, "Hold NVDA while its 20-day average is above its 200-day average. Otherwise hold cash.");
  assert.deepEqual(sent[0].strategy.universe.symbols, ["NVDA"]);
  assert.ok(r.body.curves.strategy.length <= 401, "curves are thinned");
});

test("visitors can't send rules, unknown symbols or silly numbers", async () => {
  const bad = [
    golden({ symbol: "SPY; DROP TABLE" }),
    golden({ symbol: "../../etc/passwd" }),
    golden({ symbol: "TOOLONG" }),
    golden({ symbol: "FAKE/USD" }),
    golden({ symbol: "" }),
    golden({ fast: 200, slow: 50 }),
    golden({ fast: 1e9 }),
    golden({ fast: 2.5 }),
    golden({ fast: "" }),
    golden({ fast: { $gt: 0 } }),
    golden({}, { start: "yesterday" }),
    golden({}, { recipe: "__proto__" }),
    { strategy: { rules: [] } },
    [],
    "null",
    "not json",
  ];
  for (const b of bad) {
    const r = await post(b);
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.equal(typeof r.body.error, "string");
  }
  assert.equal((await post("x".repeat(3000))).status, 413);
  assert.equal(sent.length, 0, "nothing reached the engine");
  // Extra fields are dropped, not passed on.
  await post(golden({ symbol: "SPY", rules: "evil", then: "evil" }));
  assert.doesNotMatch(JSON.stringify(sent), /evil/);
});

test("the same test isn't run twice, but another try is judged afresh", async () => {
  await post(golden({ fast: 31 }));
  await post(golden({ fast: 31 }));
  assert.equal(sent.length, 1);
  await post(golden({ fast: 31 }, { tries: 9 }));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].tries, 9);
  await post(golden({ fast: 32 }, { tries: 1e12 }));
  assert.equal(sent[2].tries, 1000);
});

test("one caller can't take over, and others carry on", async () => {
  const codes = [];
  for (let i = 0; i < 25; i++) codes.push((await post(golden(), "6.6.6.6")).status);
  assert.equal(codes.filter((c) => c === 429).length, 5);
  assert.equal((await post(golden(), "7.7.7.7")).status, 200);
  // A forged first entry doesn't help: only the address Caddy saw counts.
  assert.equal((await post(golden(), "1.2.3.4, 6.6.6.6")).status, 429);
});

test("any US ticker works, but strangers can't use up the data allowance", async () => {
  assert.equal((await post(golden({ symbol: "gme" }))).status, 200);
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const codes = [];
  for (const l of letters) codes.push((await post(golden({ symbol: `QZ${l}` }))).status);
  assert.ok(codes.filter((c) => c === 503).length >= 5, codes.join());
  assert.equal((await post(golden({ symbol: "QZA" }, { tries: 2 }))).status, 200, "one already fetched is free");
  assert.equal((await post(golden({ symbol: "NVDA", fast: 33 }))).status, 200, "well-known ones still work");
});

test("engine trouble isn't shown to visitors, but its advice is", async (t) => {
  t.mock.method(console, "error", () => {});
  reply = () => Response.json({ error: "there's less than a year of data to test on" }, { status: 400 });
  assert.match((await post(golden({ fast: 41 }))).body.error, /less than a year/);
  reply = () => Response.json({ error: "alpaca key PK123 refused" }, { status: 502 });
  const r = await post(golden({ fast: 42 }));
  assert.equal(r.status, 502);
  assert.doesNotMatch(r.body.error, /alpaca|PK123/);
});

test("a flood waits its turn, then is turned away", async () => {
  const slot = gate(2, 3);
  let running = 0;
  let most = 0;
  const work = async () => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    return "done" as const;
  };
  const all = await Promise.all(Array.from({ length: 8 }, () => slot(work)));
  assert.equal(most, 2);
  assert.deepEqual(all.map((x) => x === "busy"), [false, false, false, false, false, true, true, true]);
  await assert.rejects(slot(() => Promise.reject(new Error("x"))));
  assert.equal(await slot(work), "done", "a failure frees its place");
});

test("the rate limit refills, and the cache forgets the oldest", () => {
  let now = 0;
  const allow = rateLimit(2, 60, () => now);
  assert.deepEqual([allow("a"), allow("a"), allow("a")], [true, true, false]);
  now += 1000;
  assert.equal(allow("a"), true);
  const c = lru<number>(2);
  c.set("a", 1);
  c.set("b", 2);
  c.get("a");
  c.set("c", 3);
  assert.deepEqual([c.get("a"), c.get("b"), c.get("c")], [1, undefined, 3]);
});

test("a link carries every value", () => {
  const r = recipeOf("momentum")!;
  const q = new URL(linkTo(r, { top: 2, days: 63, symbols: "SPY QQQ NVDA" }, "2019-05-01"), "http://x").searchParams;
  assert.deepEqual(Object.fromEntries(q), { s: "momentum", top: "2", days: "63", symbols: "SPY QQQ NVDA", from: "2019-05-01" });
});
