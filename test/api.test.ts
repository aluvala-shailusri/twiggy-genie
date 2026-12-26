import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { migrate } from "../src/db/migrate.js";
import { DEFAULT_LIMITS } from "../src/routes/api.js";
import { findMcpTokenUser } from "../src/services/auth.js";
import { serve, startDatabase } from "./helpers.js";

const PASSWORD = "correct horse battery";
const EVAL_BODY = { diet: "veg", allergens: [], city: "Bengaluru", budget: 500 };
const generous = { windowMs: 60_000, limit: 10_000 };

describe("M1 HTTP API against PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof startDatabase>>;
  let app: Awaited<ReturnType<typeof serve>>;

  before(async () => {
    database = await startDatabase();
    app = await serve({ db: database.db, limits: { login: generous, signup: generous, evalToken: generous } });
  });
  after(async () => {
    await app?.close();
    await database?.stop();
  });

  const count = async (table: string) =>
    (await database.db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;

  async function signup(email: string) {
    const response = await app.call("POST", "/api/auth/signup", { body: { email, password: PASSWORD } });
    assert.equal(response.status, 201, response.text);
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    return { response, cookie, as: { headers: { cookie } } };
  }

  const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
  // 200 means authentication passed and the MCP server answered.
  const mcpStatus = async (token: string) =>
    (await app.call("POST", "/mcp", {
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 1, method: "ping" },
    })).status;

  test("migrations apply once, with row level security on every table", async () => {
    assert.deepEqual(database.applied, ["001_init.sql", "002_commerce.sql", "003_order_simulation_speed.sql", "004_agent.sql", "005_safety_policy.sql", "006_operation_ledger.sql", "007_operation_actions.sql", "008_cart_proposals.sql", "009_rate_limits.sql"]);
    assert.deepEqual(await migrate(database.db), []);
    const { rows } = await database.db.query(
      "SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY relname",
    );
    assert.deepEqual(
      rows.map((row) => [row.relname, row.relrowsecurity]),
      [
        "agent_approvals", "agent_cancellations", "agent_cart_ops", "agent_cart_proposals", "agent_conversations", "agent_operations", "cart_items", "carts", "dishes", "mcp_tokens", "order_confirmations", "order_items", "order_status_events",
        "orders", "profiles", "rate_limits", "restaurants", "safety_policies", "schema_migrations", "sessions", "users",
      ].map((name) => [name, true]),
    );
  });

  test("populated M1 upgrades without losing profiles and non-owner access is denied", async (t) => {
    const upgraded = await startDatabase(true);
    t.after(() => upgraded.stop());
    assert.deepEqual(upgraded.applied, ["002_commerce.sql", "003_order_simulation_speed.sql", "004_agent.sql", "005_safety_policy.sql", "006_operation_ledger.sql", "007_operation_actions.sql", "008_cart_proposals.sql", "009_rate_limits.sql"]);
    const profile = await upgraded.db.query("SELECT city, diet, allergens, default_budget_paise, lat, lng, version FROM profiles");
    assert.deepEqual(profile.rows, [{
      city: "Mumbai", diet: "veg", allergens: ["soy"], default_budget_paise: 12345, lat: null, lng: null, version: 0,
    }]);
    const client = await upgraded.db.connect();
    try {
      await client.query("INSERT INTO carts(user_id) SELECT user_id FROM profiles");
      await client.query("CREATE ROLE public_reader NOLOGIN");
      await client.query("GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public TO public_reader");
      await client.query("SET ROLE public_reader");
      assert.deepEqual((await client.query("SELECT * FROM profiles")).rows, []);
      assert.deepEqual((await client.query("SELECT * FROM carts")).rows, []);
      await assert.rejects(client.query("INSERT INTO carts(user_id) VALUES (gen_random_uuid())"), { code: "42501" });
    } finally {
      client.release(true);
    }
  });

  test("health and UI respond, unknown API paths are 404", async () => {
    assert.equal((await app.call("GET", "/health")).status, 200);
    assert.equal((await app.call("GET", "/")).status, 200);
    assert.equal((await app.call("GET", "/api/nothing")).status, 404);
  });

  test("signup succeeds with a protected cookie and an Argon2id hash", async () => {
    const { response, cookie, as } = await signup("Asha@Example.com");
    assert.deepEqual(response.body, { user: { email: "asha@example.com" } });
    const header = response.headers.get("set-cookie")!;
    assert.match(header, /HttpOnly/);
    assert.match(header, /SameSite=Lax/);
    assert.match(header, /Max-Age=604800/);
    assert.doesNotMatch(header, /Secure/);

    const stored = await database.db.query("SELECT password_hash FROM users WHERE email = 'asha@example.com'");
    assert.match(stored.rows[0].password_hash, /^\$argon2id\$/);
    const sessions = await database.db.query("SELECT hashed_session_token FROM sessions");
    assert.ok(sessions.rows.every((row) => !cookie.includes(row.hashed_session_token)));
    assert.equal((await app.call("GET", "/api/auth/me", as)).body.user.email, "asha@example.com");
  });

  test("cookie is Secure in production", async (t) => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const production = await serve({ db: database.db });
    t.after(async () => {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
      await production.close();
    });
    const response = await production.call("POST", "/api/auth/signup", {
      body: { email: "secure@example.com", password: PASSWORD },
    });
    assert.match(response.headers.get("set-cookie")!, /Secure/);
  });

  test("duplicate email is rejected, ignoring case", async () => {
    await signup("dup@example.com");
    const again = await app.call("POST", "/api/auth/signup", {
      body: { email: "DUP@example.com", password: PASSWORD },
    });
    assert.equal(again.status, 409);
    assert.equal(again.headers.get("set-cookie"), null);
  });

  test("invalid signup input and malformed JSON are 400", async () => {
    for (const body of [
      { email: "not-an-email", password: PASSWORD },
      { email: "short@example.com", password: "short" },
      {},
      '{"email":',
    ]) {
      assert.equal((await app.call("POST", "/api/auth/signup", { body })).status, 400);
    }
  });

  test("login succeeds; wrong password and unknown email look identical", async () => {
    await signup("login@example.com");
    const good = await app.call("POST", "/api/auth/login", {
      body: { email: "login@example.com", password: PASSWORD },
    });
    assert.equal(good.status, 200);
    assert.match(good.headers.get("set-cookie")!, /tg_session=/);

    const wrong = await app.call("POST", "/api/auth/login", {
      body: { email: "login@example.com", password: "wrong password" },
    });
    const unknown = await app.call("POST", "/api/auth/login", {
      body: { email: "nobody@example.com", password: "wrong password" },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.get("set-cookie"), null);
    assert.deepEqual([unknown.status, unknown.body], [wrong.status, wrong.body]);
  });

  test("logout invalidates the session server-side", async () => {
    const { as } = await signup("logout@example.com");
    assert.equal((await app.call("POST", "/api/auth/logout", as)).status, 204);
    // Replaying the old cookie must fail.
    assert.equal((await app.call("GET", "/api/auth/me", as)).status, 401);
    assert.equal((await app.call("GET", "/api/profile", as)).status, 401);
  });

  test("expired sessions are rejected", async () => {
    const { as } = await signup("expired@example.com");
    await database.db.query(
      "UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = (SELECT id FROM users WHERE email = 'expired@example.com')",
    );
    assert.equal((await app.call("GET", "/api/auth/me", as)).status, 401);
  });

  test("unauthenticated access is rejected", async () => {
    for (const [method, path] of [
      ["GET", "/api/profile"],
      ["PATCH", "/api/profile"],
      ["GET", "/api/auth/me"],
      ["POST", "/api/mcp-tokens"],
      ["GET", "/api/mcp-tokens"],
      ["POST", "/mcp"],
    ] as const) {
      assert.equal((await app.call(method, path)).status, 401, `${method} ${path}`);
    }
    const forged = { headers: { cookie: "tg_session=forged" } };
    assert.equal((await app.call("GET", "/api/profile", forged)).status, 401);
  });

  test("profile updates are saved, with the budget stored in paise", async () => {
    const { as } = await signup("profile@example.com");
    const patch = {
      address: "12 MG Road",
      city: "Bengaluru",
      diet: "jain",
      allergens: ["peanut", "dairy", "peanut"],
      defaultBudget: 499.5,
    };
    const updated = await app.call("PATCH", "/api/profile", { ...as, body: patch });
    assert.equal(updated.status, 200, updated.text);
    const expected = { ...patch, fullName: null, allergens: ["peanut", "dairy"] };
    assert.deepEqual(updated.body.profile, expected);

    const partial = await app.call("PATCH", "/api/profile", { ...as, body: { city: "Pune" } });
    assert.deepEqual(partial.body.profile, { ...expected, city: "Pune" });
    assert.deepEqual((await app.call("GET", "/api/profile", as)).body, partial.body);

    const stored = await database.db.query(
      "SELECT default_budget_paise FROM profiles JOIN users ON users.id = user_id WHERE email = 'profile@example.com'",
    );
    assert.equal(stored.rows[0].default_budget_paise, 49950);
  });

  test("users cannot read or change each other's data", async () => {
    const alice = await signup("alice@example.com");
    const bob = await signup("bob@example.com");
    await app.call("PATCH", "/api/profile", { ...alice.as, body: { address: "Alice Street" } });
    await app.call("PATCH", "/api/profile", { ...bob.as, body: { address: "Bob Street" } });
    assert.equal((await app.call("GET", "/api/profile", alice.as)).body.profile.address, "Alice Street");

    const { rows } = await database.db.query("SELECT id FROM users WHERE email = 'alice@example.com'");
    for (const key of ["userId", "user_id"]) {
      const attempt = await app.call("PATCH", "/api/profile", { ...bob.as, body: { [key]: rows[0].id, city: "X" } });
      assert.equal(attempt.status, 400);
    }

    const token = (await app.call("POST", "/api/mcp-tokens", alice.as)).body;
    assert.equal((await app.call("DELETE", `/api/mcp-tokens/${token.id}`, bob.as)).status, 404);
    assert.deepEqual((await app.call("GET", "/api/mcp-tokens", bob.as)).body, { tokens: [] });
    assert.equal(await mcpStatus(token.token), 200);
  });

  test("invalid diet, budget and allergens are rejected", async () => {
    const { as } = await signup("invalid@example.com");
    const bad = [
      { diet: "vegan" },
      { diet: null },
      { defaultBudget: 0 },
      { defaultBudget: -10 },
      { defaultBudget: "500" },
      { defaultBudget: 10.001 },
      { defaultBudget: 1_000_000 },
      { allergens: ["pollen"] },
      { allergens: "dairy" },
      {},
    ];
    for (const body of bad) {
      const response = await app.call("PATCH", "/api/profile", { ...as, body });
      assert.equal(response.status, 400, JSON.stringify(body));
    }
    const before = await count("users");
    for (const override of [{ diet: "vegan" }, { budget: -1 }, { budget: "500" }, { allergens: ["pollen"] }, { city: "" }]) {
      const response = await app.call("POST", "/api/eval/token", { body: { ...EVAL_BODY, ...override } });
      assert.equal(response.status, 400, JSON.stringify(override));
    }
    assert.equal(await count("users"), before);
  });

  test("cross-origin cookie writes are refused", async () => {
    const { cookie } = await signup("origin@example.com");
    const response = await app.call("PATCH", "/api/profile", {
      headers: { cookie, origin: "https://attacker.example" },
      body: { city: "Delhi" },
    });
    assert.equal(response.status, 403);
  });

  test("eval token request returns only a token and creates the profile", async () => {
    const response = await app.call("POST", "/api/eval/token", {
      body: { diet: "nonveg", allergens: ["shellfish"], city: "Chennai", budget: 500 },
    });
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(Object.keys(response.body), ["token"]);
    const { rows } = await database.db.query(
      `SELECT u.source, u.email, u.password_hash, p.diet, p.allergens, p.city, p.default_budget_paise
         FROM users u JOIN profiles p ON p.user_id = u.id ORDER BY u.created_at DESC LIMIT 1`,
    );
    assert.deepEqual(rows[0], {
      source: "eval",
      email: null,
      password_hash: null,
      diet: "nonveg",
      allergens: ["shellfish"],
      city: "Chennai",
      default_budget_paise: 50000,
    });
  });

  test("eval token works without a budget, as in most official intents", async () => {
    const body = { diet: "eggetarian", city: "Delhi" };
    assert.equal((await app.call("POST", "/api/eval/token", { body })).status, 200);
  });

  test("every eval request creates a fresh user", async () => {
    const [users, profiles] = [await count("users"), await count("profiles")];
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => app.call("POST", "/api/eval/token", { body: EVAL_BODY })),
    );
    assert.equal(new Set(responses.map((response) => response.body.token)).size, 5);
    assert.equal(await count("users"), users + 5);
    assert.equal(await count("profiles"), profiles + 5);
  });

  test("bearer authentication accepts eval and user tokens, and nothing else", async () => {
    const evalToken = (await app.call("POST", "/api/eval/token", { body: EVAL_BODY })).body.token;
    assert.equal(await mcpStatus(evalToken), 200);

    const { cookie, as } = await signup("bearer@example.com");
    const created = await app.call("POST", "/api/mcp-tokens", { ...as, body: { expiresInDays: 1 } });
    assert.equal(created.status, 201);
    assert.equal(await mcpStatus(created.body.token), 200);

    const sessionToken = cookie.split("=")[1]!;
    assert.equal(await mcpStatus(sessionToken), 401);
    assert.equal(await mcpStatus("tg_mcp_forged"), 401);
    assert.equal((await app.call("POST", "/mcp", as)).status, 401);
  });

  test("revoked and expired tokens are rejected", async () => {
    const { as } = await signup("revoke@example.com");
    const revoked = (await app.call("POST", "/api/mcp-tokens", as)).body;
    const expired = (await app.call("POST", "/api/mcp-tokens", as)).body;
    assert.equal((await app.call("DELETE", `/api/mcp-tokens/${revoked.id}`, as)).status, 204);
    await database.db.query("UPDATE mcp_tokens SET expires_at = now() - interval '1 second' WHERE id = $1", [
      expired.id,
    ]);
    assert.equal(await mcpStatus(revoked.token), 401);
    assert.equal(await mcpStatus(expired.token), 401);
    assert.equal((await app.call("DELETE", "/api/mcp-tokens/not-a-uuid", as)).status, 404);
  });

  test("active MCP tokens per user are limited, also under concurrency", async () => {
    const { as } = await signup("many@example.com");
    const responses = await Promise.all(Array.from({ length: 14 }, () => app.call("POST", "/api/mcp-tokens", as)));
    assert.equal(responses.filter((response) => response.status === 201).length, 10);
    assert.equal(responses.filter((response) => response.status === 409).length, 4);
  });

  test("responses expose no password, hash or stored token", async () => {
    const { response, as } = await signup("secrets@example.com");
    const token = (await app.call("POST", "/api/mcp-tokens", as)).body.token;
    const responses = [
      response,
      await app.call("GET", "/api/auth/me", as),
      await app.call("GET", "/api/profile", as),
      await app.call("GET", "/api/mcp-tokens", as),
    ];
    const secrets = await database.db.query(
      "SELECT password_hash AS s FROM users WHERE password_hash IS NOT NULL UNION SELECT hashed_token FROM mcp_tokens UNION SELECT hashed_session_token FROM sessions",
    );
    for (const { text } of responses) {
      for (const secret of [PASSWORD, token, ...secrets.rows.map((row) => row.s)]) {
        assert.ok(!text.includes(secret));
      }
      assert.doesNotMatch(text, /password|hash|user_?id/i);
    }
  });

  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
  const userIdOf = async (token: string) =>
    (await database.db.query("SELECT user_id FROM mcp_tokens WHERE hashed_token = $1", [sha256(token)])).rows[0]
      ?.user_id as string | undefined;

  test("each eval token maps to its own user and persisted profile", async () => {
    const bodies = [
      { diet: "jain", allergens: ["dairy", "soy"], city: "Pune", budget: 249.5 },
      { diet: "nonveg", allergens: [], city: "Mumbai" },
    ];
    const userIds: string[] = [];
    for (const body of bodies) {
      const { token } = (await app.call("POST", "/api/eval/token", { body })).body;
      const userId = (await findMcpTokenUser(database.db, token))!;
      assert.equal(userId, await userIdOf(token));
      userIds.push(userId);
      const { rows } = await database.db.query(
        "SELECT diet, allergens, city, default_budget_paise FROM profiles WHERE user_id = $1",
        [userId],
      );
      assert.deepEqual(rows, [
        {
          diet: body.diet,
          allergens: body.allergens,
          city: body.city,
          default_budget_paise: body.budget === undefined ? null : 24950,
        },
      ]);
    }
    assert.notEqual(userIds[0], userIds[1]);
  });

  test("a new login rotates the session token and ends the old one", async () => {
    const first = await signup("rotate@example.com");
    const login = await app.call("POST", "/api/auth/login", {
      ...first.as,
      body: { email: "rotate@example.com", password: PASSWORD },
    });
    assert.equal(login.status, 200, login.text);
    const second = login.headers.get("set-cookie")!.split(";")[0]!;
    assert.notEqual(second, first.cookie);
    assert.equal((await app.call("GET", "/api/auth/me", first.as)).status, 401);
    assert.equal((await app.call("GET", "/api/auth/me", { headers: { cookie: second } })).status, 200);
  });

  test("the database holds only token hashes", async () => {
    const { cookie, as } = await signup("hashes@example.com");
    const session = cookie.split("=")[1]!;
    const mcp = (await app.call("POST", "/api/mcp-tokens", as)).body.token;
    const evalToken = (await app.call("POST", "/api/eval/token", { body: EVAL_BODY })).body.token;

    const has = async (table: string, column: string, value: string) =>
      (await database.db.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [value])).rowCount === 1;
    assert.ok(await has("sessions", "hashed_session_token", sha256(session)));
    assert.ok(await has("mcp_tokens", "hashed_token", sha256(mcp)));
    assert.ok(await has("mcp_tokens", "hashed_token", sha256(evalToken)));

    // No column of any row contains a plaintext token.
    for (const table of ["users", "profiles", "sessions", "mcp_tokens"]) {
      const { rows } = await database.db.query(`SELECT row_to_json(t)::text AS row FROM ${table} t`);
      for (const token of [session, mcp, evalToken]) {
        assert.ok(rows.every(({ row }) => !row.includes(token)), table);
      }
    }
  });

  test("expired eval tokens are rejected", async () => {
    const { token } = (await app.call("POST", "/api/eval/token", { body: EVAL_BODY })).body;
    assert.equal(await mcpStatus(token), 200);
    await database.db.query("UPDATE mcp_tokens SET expires_at = now() - interval '1 second' WHERE hashed_token = $1", [
      sha256(token),
    ]);
    assert.equal(await mcpStatus(token), 401);
  });

  test("an active token stays listed and revocable behind many newer dead ones", async () => {
    const { as } = await signup("history@example.com");
    const active = (await app.call("POST", "/api/mcp-tokens", as)).body;
    await database.db.query(
      `INSERT INTO mcp_tokens (user_id, hashed_token, expires_at, revoked_at, created_at)
       SELECT user_id, 'dead-' || n, now() + interval '1 day', now(), now() + make_interval(secs => n)
         FROM mcp_tokens, generate_series(1, 120) AS n WHERE id = $1`,
      [active.id],
    );
    const listed = await app.call("GET", "/api/mcp-tokens", as);
    assert.equal(listed.body.tokens[0].id, active.id);
    assert.deepEqual(Object.keys(listed.body.tokens[0]).sort(), ["createdAt", "expiresAt", "id", "revokedAt"]);
    assert.ok(!listed.text.includes(active.token));
    assert.equal((await app.call("DELETE", `/api/mcp-tokens/${active.id}`, as)).status, 204);
    assert.equal(await mcpStatus(active.token), 401);
  });

  test("one user cannot list or revoke another user's tokens", async () => {
    const owner = await signup("owner@example.com");
    const other = await signup("other@example.com");
    const token = (await app.call("POST", "/api/mcp-tokens", owner.as)).body;
    const own = (await app.call("POST", "/api/mcp-tokens", other.as)).body;

    const listed = (await app.call("GET", "/api/mcp-tokens", other.as)).body.tokens;
    assert.deepEqual(listed.map((entry: { id: string }) => entry.id), [own.id]);
    assert.equal((await app.call("DELETE", `/api/mcp-tokens/${token.id}`, other.as)).status, 404);
    assert.equal((await app.call("DELETE", `/api/mcp-tokens/${token.id}`)).status, 401);
    // An MCP token is not a login for token management.
    assert.equal((await app.call("DELETE", `/api/mcp-tokens/${token.id}`, bearer(own.token))).status, 401);

    const { rows } = await database.db.query("SELECT revoked_at FROM mcp_tokens WHERE id = $1", [token.id]);
    assert.equal(rows[0].revoked_at, null);
    assert.equal(await mcpStatus(token.token), 200);
  });

  test("budgets that are negative, non-finite or round to zero paise are rejected", async () => {
    const { as } = await signup("budget@example.com");
    const users = await count("users");
    // Raw JSON: 1e999 parses to Infinity.
    for (const budget of ["-0.01", "-1", "0", "-0", "1e-9", "0.001", "0.004", "0.005", "1e999", "-1e999", '"NaN"']) {
      const profile = await app.call("PATCH", "/api/profile", { ...as, body: `{"defaultBudget":${budget}}` });
      assert.equal(profile.status, 400, `profile ${budget}`);
      const body = `{"diet":"veg","city":"Pune","budget":${budget}}`;
      assert.equal((await app.call("POST", "/api/eval/token", { body })).status, 400, `eval ${budget}`);
    }
    assert.equal(await count("users"), users);

    const smallest = await app.call("PATCH", "/api/profile", { ...as, body: { defaultBudget: 0.01 } });
    assert.equal(smallest.body.profile.defaultBudget, 0.01);
    for (const budget of [null, undefined]) {
      const body = { diet: "veg", city: "Pune", budget };
      assert.equal((await app.call("POST", "/api/eval/token", { body })).status, 200);
    }
  });

  test("embedded NUL characters are rejected in every text input", async () => {
    const { as } = await signup("nul@example.com");
    const [users, sessions] = [await count("users"), await count("sessions")];
    const requests: [string, string, object][] = [
      ["POST", "/api/auth/signup", { email: "a\0b@example.com", password: PASSWORD }],
      ["POST", "/api/auth/signup", { email: "nul2@example.com", password: "password\u0000123" }],
      ["POST", "/api/auth/login", { email: "nul@example.com\0", password: PASSWORD }],
      ["POST", "/api/auth/login", { email: "nul@example.com", password: `${PASSWORD}\0` }],
      ["PATCH", "/api/profile", { fullName: "A\0sha" }],
      ["PATCH", "/api/profile", { address: "12 MG Road\0" }],
      ["PATCH", "/api/profile", { city: "\0" }],
      ["PATCH", "/api/profile", { diet: "veg\0" }],
      ["PATCH", "/api/profile", { allergens: ["dairy\0"] }],
      ["POST", "/api/eval/token", { ...EVAL_BODY, city: "Pu\0ne" }],
    ];
    for (const [method, path, body] of requests) {
      const response = await app.call(method, path, { ...as, body });
      assert.equal(response.status, 400, `${method} ${path} ${JSON.stringify(body)}`);
    }
    assert.deepEqual([await count("users"), await count("sessions")], [users, sessions]);
  });

  test("login and eval-token routes are rate limited", async (t) => {
    const limited = await serve({ db: database.db });
    t.after(() => limited.close());

    const login = { body: { email: "nobody@example.com", password: "wrong password" } };
    for (let i = 0; i < DEFAULT_LIMITS.login.limit; i++) {
      assert.equal((await limited.call("POST", "/api/auth/login", login)).status, 401);
    }
    assert.equal((await limited.call("POST", "/api/auth/login", login)).status, 429);

    for (let i = 0; i < DEFAULT_LIMITS.evalToken.limit; i++) {
      assert.equal((await limited.call("POST", "/api/eval/token", { body: EVAL_BODY })).status, 200);
    }
    assert.equal((await limited.call("POST", "/api/eval/token", { body: EVAL_BODY })).status, 429);
  });
});
