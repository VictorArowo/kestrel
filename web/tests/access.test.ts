import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { engine, setup } from "./harness";

const env = process.env as Record<string, string | undefined>;
const before = { ...env };
afterEach(() => {
  for (const name of ["NODE_ENV", "KESTREL_OWNER_TOKEN", "CRON_SECRET"]) {
    if (before[name] === undefined) delete env[name];
    else env[name] = before[name];
  }
});

test("in production without an owner token, nobody is the owner", async () => {
  const { isOwner, ownerOnly, tokenMatches, ownerCookieValue } = await import("@/lib/owner");
  delete env.KESTREL_OWNER_TOKEN;
  env.NODE_ENV = "production";
  assert.equal(await isOwner(), false);
  assert.equal((await ownerOnly())!.status, 403);
  assert.equal(tokenMatches(""), false);
  assert.equal(tokenMatches("undefined"), false);
  // Otherwise the cookie would be the hash of a known string.
  assert.throws(() => ownerCookieValue());
  env.NODE_ENV = "development";
  assert.equal(await isOwner(), true);
});

test("the paper loop's endpoint needs its secret, and is closed without one", async () => {
  const k = await setup();
  const { GET } = await import("@/app/api/paper/run/route");
  engine.decide = () => assert.fail("nothing should run");
  const call = async (authorization?: string) => (await GET(new Request("http://x/api/paper/run", { headers: authorization ? { authorization } : {} }))).status;
  delete env.CRON_SECRET;
  assert.equal(await call(), 401);
  assert.equal(await call("Bearer undefined"), 401);
  assert.equal(await call("Bearer "), 401);
  env.CRON_SECRET = "s3cret";
  assert.equal(await call(), 401);
  assert.equal(await call("Bearer s3cre\u00e9"), 401);
  assert.equal((await k.db.select().from(k.paperRuns)).length, 0);
  assert.equal(await call("Bearer s3cret"), 200);
});

test("the health check counts problems without describing them", async () => {
  const k = await setup();
  const { GET } = await import("@/app/api/paper/health/route");
  assert.equal((await GET()).status, 200);
  await k.db.delete(k.paperRuns);
  await k.deploy(1000);
  const res = await GET();
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false, alerts: 1 });
});
