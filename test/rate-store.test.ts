/** Shared rate limits: counters in PostgreSQL, so that instances with no memory in common agree. Disposable local database. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PostgresStore, withSharedCounters } from "../src/middleware/rate-store.js";
import { DEFAULT_LIMITS } from "../src/routes/api.js";
import { serve, startDatabase } from "./helpers.js";

const EVAL_BODY = { diet: "veg", allergens: [], city: "Bengaluru", budget: 500 };
const generous = { windowMs: 60_000, limit: 100_000 };

describe("shared rate limits in PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof startDatabase>>;
  before(async () => {
    database = await startDatabase();
  });
  after(() => database?.stop());

  test("concurrent hits are all counted, exactly once each", async () => {
    const store = new PostgresStore(database.db, `t-${randomUUID()}`, 60_000);
    const results = await Promise.all(Array.from({ length: 40 }, () => store.increment("client")));
    assert.deepEqual(results.map((r) => r.totalHits).sort((a, b) => a - b), Array.from({ length: 40 }, (_, i) => i + 1));
    // The window ends when it began plus its length, and does not move with later hits.
    assert.equal(new Set(results.map((r) => r.resetTime!.getTime())).size, 1);
  });

  test("a window ends, and the next hit starts a new one", async () => {
    const store = new PostgresStore(database.db, `t-${randomUUID()}`, 300);
    assert.equal((await store.increment("k")).totalHits, 1);
    assert.equal((await store.increment("k")).totalHits, 2);
    await delay(400);
    assert.equal((await store.get("k")), undefined);
    const fresh = await store.increment("k");
    assert.equal(fresh.totalHits, 1);
    assert.ok(fresh.resetTime!.getTime() > Date.now());
  });

  test("limiters and clients are counted apart", async () => {
    const a = new PostgresStore(database.db, `a-${randomUUID()}`, 60_000);
    const b = new PostgresStore(database.db, `b-${randomUUID()}`, 60_000);
    await a.increment("same");
    await a.increment("same");
    assert.equal((await b.increment("same")).totalHits, 1);
    assert.equal((await a.increment("other")).totalHits, 1);
    assert.equal((await a.get("same"))!.totalHits, 2);
  });

  test("a hit can be taken back and a client reset, never below zero", async () => {
    const store = new PostgresStore(database.db, `t-${randomUUID()}`, 60_000);
    await store.increment("k");
    await store.increment("k");
    await store.decrement("k");
    assert.equal((await store.get("k"))!.totalHits, 1);
    await store.decrement("k");
    await store.decrement("k");
    assert.equal((await store.get("k"))!.totalHits, 0);
    await store.resetKey("k");
    assert.equal(await store.get("k"), undefined);
  });

  test("every configured limit gets its own named counter, and thresholds are untouched", () => {
    const counted = withSharedCounters(DEFAULT_LIMITS, database.db);
    assert.deepEqual(Object.keys(counted), Object.keys(DEFAULT_LIMITS));
    const prefixes = Object.values(counted).map((limit) => (limit.store as PostgresStore).prefix);
    assert.equal(new Set(prefixes).size, prefixes.length);
    for (const [name, limit] of Object.entries(counted)) {
      const { store: _, ...rest } = limit;
      assert.deepEqual(rest, (DEFAULT_LIMITS as unknown as Record<string, unknown>)[name], name);
    }
  });

  test("two instances over one database share a limit; without it each counts alone", async (t) => {
    const limits = { signup: { windowMs: 60_000, limit: 2 }, login: generous, evalToken: generous };
    const [one, two] = [await serve({ db: database.db, limits, sharedRateLimits: true }), await serve({ db: database.db, limits, sharedRateLimits: true })];
    t.after(() => Promise.all([one.close(), two.close()]));
    const signup = (app: typeof one) => app.call("POST", "/api/auth/signup", { body: { email: `${randomUUID()}@example.com`, password: "correct horse battery" } });
    assert.equal((await signup(one)).status, 201);
    assert.equal((await signup(two)).status, 201);
    const refused = await signup(one);
    assert.equal(refused.status, 429);
    assert.equal(refused.body.error, "RATE_LIMIT_EXCEEDED");
    assert.ok(refused.body.retryAfterSeconds >= 1);
    assert.ok(Number(refused.headers.get("retry-after")) >= 1);
    assert.equal((await signup(two)).status, 429);

    // The memory default is per process, as before.
    const [alone, other] = [await serve({ db: database.db, limits }), await serve({ db: database.db, limits })];
    t.after(() => Promise.all([alone.close(), other.close()]));
    assert.deepEqual([(await signup(alone)).status, (await signup(other)).status], [201, 201]);
  });

  test("failed logins count across instances and a successful one does not", async (t) => {
    const limits = { login: { windowMs: 60_000, limit: 3, skipSuccessfulRequests: true }, signup: generous, evalToken: generous };
    const [one, two] = [await serve({ db: database.db, limits, sharedRateLimits: true }), await serve({ db: database.db, limits, sharedRateLimits: true })];
    t.after(() => Promise.all([one.close(), two.close()]));
    const email = `${randomUUID()}@example.com`;
    await one.call("POST", "/api/auth/signup", { body: { email, password: "correct horse battery" } });
    const attempt = (app: typeof one, password: string) => app.call("POST", "/api/auth/login", { body: { email, password } });
    // Good logins are taken back, however many there are.
    for (let i = 0; i < 5; i++) assert.equal((await attempt(i % 2 ? one : two, "correct horse battery")).status, 200);
    assert.equal((await attempt(one, "wrong password")).status, 401);
    assert.equal((await attempt(two, "wrong password")).status, 401);
    assert.equal((await attempt(one, "wrong password")).status, 401);
    assert.equal((await attempt(two, "wrong password")).status, 429);
  });

  test("evaluation-token and MCP limits are shared and keep their thresholds", async (t) => {
    const limits = { evalToken: { windowMs: 60_000, limit: 2 }, mcp: { windowMs: 60_000, limit: 3 }, signup: generous, login: generous };
    const [one, two] = [await serve({ db: database.db, limits, sharedRateLimits: true }), await serve({ db: database.db, limits, sharedRateLimits: true })];
    t.after(() => Promise.all([one.close(), two.close()]));
    const token = async (app: typeof one) => app.call("POST", "/api/eval/token", { body: EVAL_BODY });
    const first = await token(one);
    assert.equal(first.status, 200);
    assert.equal((await token(two)).status, 200);
    assert.equal((await token(one)).status, 429);

    const bearer = first.body.token as string;
    const ping = (app: typeof one) =>
      app.call("POST", "/mcp", {
        headers: { authorization: `Bearer ${bearer}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
        body: { jsonrpc: "2.0", id: 1, method: "ping" },
      });
    assert.deepEqual([(await ping(one)).status, (await ping(two)).status, (await ping(one)).status], [200, 200, 200]);
    const limited = await ping(two);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  });

  test("a database that cannot count does not let requests through uncounted", async (t) => {
    const limits = { signup: { windowMs: 60_000, limit: 5 }, login: generous, evalToken: generous };
    const app = await serve({ db: database.db, limits, sharedRateLimits: true });
    t.after(() => app.close());
    await database.db.query("ALTER TABLE rate_limits RENAME TO rate_limits_away");
    t.after(() => database.db.query("ALTER TABLE rate_limits_away RENAME TO rate_limits"));
    const response = await app.call("POST", "/api/auth/signup", { body: { email: `${randomUUID()}@example.com`, password: "correct horse battery" } });
    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { error: "INTERNAL_ERROR" });
  });
});
