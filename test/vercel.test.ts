/**
 * Vercel deployment: configuration, packaging, startup validation and the function handler. Local only: a disposable
 * database, no Vercel account, no network. Static-file checks run when `npm run build` has produced public/.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { poolConfig, supabaseCaPath } from "../src/db/pool.js";
import { ConfigError } from "../src/errors.js";
import { withoutRewriteParam } from "../src/vercel.js";
import { createRuntime } from "../src/runtime.js";
import { startDatabase } from "./helpers.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const vercel = JSON.parse(read("vercel.json"));

describe("vercel.json", () => {
  test("one function serves /health, /api/* and /mcp, and the static site is what the frontend build writes", () => {
    const sources = vercel.rewrites.map((r: { source: string }) => r.source);
    for (const path of ["/health", "/mcp", "/mcp/:path*", "/api/:path*"]) assert.ok(sources.includes(path), path);
    assert.ok(vercel.rewrites.every((r: { destination: string }) => r.destination === "/api/twiggy"));
    assert.ok(existsSync(join(root, "api/twiggy.js")));
    assert.ok(vercel.functions["api/twiggy.js"]);
    assert.equal(vercel.outputDirectory, "public");
    assert.match(read("web/vite.config.ts"), /outDir: "\.\.\/public"/);
    assert.equal(vercel.buildCommand, "npm run build");
    // Neither environment values nor the legacy builds list belong here.
    assert.equal(vercel.env, undefined);
    assert.equal(vercel.build, undefined);
    assert.equal(vercel.builds, undefined);
  });

  test("the function carries the Supabase CA and runs long enough for a Genie turn", () => {
    const fn = vercel.functions["api/twiggy.js"];
    assert.match(fn.includeFiles, /certs/);
    assert.ok(existsSync(join(root, "certs/supabase-ca.crt")));
    assert.match(read("certs/supabase-ca.crt"), /BEGIN CERTIFICATE/);
    // Three default model calls plus the margin the startup check demands.
    assert.ok(fn.maxDuration * 1000 >= 3 * 60_000 + 10_000);
    assert.equal(read("api/twiggy.js").includes("dist/src/vercel.js"), true);
  });

  test("API calls are same-origin: the frontend never names a host", () => {
    const sources = (dir: string): string[] =>
      readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() && entry.name !== "assets" ? sources(join(dir, entry.name)) : /\.(ts|tsx)$/.test(entry.name) ? [join(dir, entry.name)] : [],
      );
    for (const file of sources("web/src")) {
      assert.doesNotMatch(read(file), /fetch\(\s*["'`]https?:\/\/|baseURL|VITE_[A-Z_]*(KEY|SECRET|URL)/, file);
    }
  });

  test("uploads leave out the dataset, local profiles and environment files", () => {
    const ignored = read(".vercelignore").split("\n");
    for (const entry of [".env", "twiggy_genie_v1", "edge-profile", "node_modules"]) assert.ok(ignored.includes(entry), entry);
    assert.match(read(".gitignore"), /^\.vercel\/$/m);
  });
});

describe("built frontend", { skip: !existsSync(join(root, "public/index.html")) && "run `npm run build` first" }, () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));

  test("it contains the licensed food pictures in both sizes", () => {
    const images = files(join(root, "public/assets")).filter((f) => f.endsWith(".jpg"));
    // 57 licensed pictures in two sizes (identical files are stored once).
    assert.ok(images.length >= 100, `${images.length} images`);
    assert.ok(images.every((f) => statSync(f).size > 1000));
  });

  test("no server secret or connection string is in anything the browser can fetch", () => {
    const text = files(join(root, "public")).filter((f) => /\.(js|css|html|json|map|txt)$/.test(f));
    assert.ok(text.length > 0);
    const secrets = ["GEMINI_API_KEY", "DATABASE_URL", "SERVICE_ROLE", "SUPABASE_"].concat(
      ["GEMINI_API_KEY", "DATABASE_URL"].flatMap((name) => (process.env[name] ? [process.env[name]!] : [])),
    );
    for (const file of text) {
      const body = readFileSync(file, "utf8");
      for (const secret of secrets) assert.ok(!body.includes(secret), `${file} contains ${secret.slice(0, 8)}…`);
      assert.doesNotMatch(body, /postgres(?:ql)?:\/\/|AIza[0-9A-Za-z_-]{30,}|BEGIN (?:RSA |EC )?PRIVATE KEY/, file);
    }
  });
});

describe("database settings for a serverless instance", () => {
  test("the pool is small by default for one instance, configurable, and always verified", () => {
    const url = "postgresql://u:p@db.abcd.supabase.co:5432/postgres";
    assert.equal(poolConfig(url, { max: 3 }).max, 3);
    assert.equal(poolConfig(url).max, 10);
    assert.equal(poolConfig(url, { max: 2, idleTimeoutMillis: 5000 }).idleTimeoutMillis, 5000);
    for (const bad of [0, -1, 1.5, 101, NaN]) assert.throws(() => poolConfig(url, { max: bad }), ConfigError, String(bad));
    const ssl = poolConfig(url).ssl as { rejectUnauthorized: boolean; ca: string };
    assert.equal(ssl.rejectUnauthorized, true);
    assert.match(ssl.ca, /BEGIN CERTIFICATE/);
    // The transaction pooler's host is a Supabase host too, so it gets the same verification.
    assert.equal((poolConfig("postgresql://u:p@aws-0-ap-south-1.pooler.supabase.com:6543/postgres").ssl as { rejectUnauthorized: boolean }).rejectUnauthorized, true);
  });

  test("the certificate is found beside the compiled code or under the working directory, and never skipped", () => {
    const here = fileURLToPath(new URL("../../certs/supabase-ca.crt", import.meta.url));
    assert.equal(supabaseCaPath(["/nowhere/a.crt", here]), here);
    assert.equal(supabaseCaPath(), existsSync(here) ? supabaseCaPath() : here);
    assert.throws(() => supabaseCaPath(["/nowhere/a.crt", "/nowhere/b.crt"]), /CA certificate/);
  });
});

describe("startup validation", () => {
  const base = { DATABASE_URL: "postgresql://u:p@127.0.0.1:5999/postgres", RATE_LIMIT_STORE: "memory" };
  const refused = (env: Record<string, string>, message: RegExp, serverless = true) =>
    assert.rejects(createRuntime({ env: { ...base, ...env }, serverless }), (error: Error) => error instanceof ConfigError && message.test(error.message) && !error.message.includes(base.DATABASE_URL));

  test("a Gemini timeout that cannot fit in the function's duration is refused", async () => {
    await refused({ GEMINI_API_KEY: "k", GEMINI_MODEL: "m", GEMINI_TIMEOUT_MS: "120000", FUNCTION_MAX_DURATION_SECONDS: "300" }, /too large for a function/);
    await refused({ GEMINI_API_KEY: "k", GEMINI_MODEL: "m", FUNCTION_MAX_DURATION_SECONDS: "60" }, /too large for a function/);
    await refused({ GEMINI_TIMEOUT_MS: "999999" }, /at most 300000/);
  });

  test("a timeout that fits is accepted, and without a Gemini key the duration does not matter", async () => {
    for (const env of [{ GEMINI_API_KEY: "k", GEMINI_MODEL: "m", GEMINI_TIMEOUT_MS: "20000", FUNCTION_MAX_DURATION_SECONDS: "100" }, { FUNCTION_MAX_DURATION_SECONDS: "5" }]) {
      const runtime = await createRuntime({ env: { ...base, ...env }, serverless: true });
      await runtime.close();
    }
  });

  test("bad settings stop startup without quoting the connection string", async () => {
    await refused({ DATABASE_URL: "" }, /DATABASE_URL is not set/);
    await refused({ RATE_LIMIT_STORE: "redis" }, /memory or postgres/);
    await refused({ DB_POOL_MAX: "0" }, /pool size/);
    await refused({ DB_POOL_MAX: "many" }, /pool size/);
    await refused({ NODE_ENV: "production" }, /ALLOWED_HOSTS is required/);
    await refused({ TRUST_PROXY: "-1" }, /TRUST_PROXY/);
  });

  test("a serverless instance keeps a small pool; a long-running server a larger one", async () => {
    const small = await createRuntime({ env: base, serverless: true });
    const large = await createRuntime({ env: base });
    const custom = await createRuntime({ env: { ...base, DB_POOL_MAX: "5" }, serverless: true });
    assert.deepEqual([small.db.options.max, large.db.options.max, custom.db.options.max], [3, 10, 5]);
    await Promise.all([small.close(), large.close(), custom.close()]);
  });

  test("shared limits are the serverless default, and say so plainly when the migration is missing", async () => {
    const database = await startDatabase();
    try {
      const { host, port, user, password, database: name } = database.db.options as unknown as Record<string, string>;
      const env = { DATABASE_URL: `postgresql://${user}:${password}@${host}:${port}/${name}` };
      const ok = await createRuntime({ env, serverless: true });
      await ok.close();
      await database.db.query("DROP TABLE rate_limits");
      await assert.rejects(createRuntime({ env, serverless: true }), /migration 009/);
      // Chosen explicitly, memory counters need no table.
      await (await createRuntime({ env: { ...env, RATE_LIMIT_STORE: "memory" }, serverless: true })).close();
    } finally {
      await database.stop();
    }
  });
});

describe("the function handler", () => {
  let database: Awaited<ReturnType<typeof startDatabase>>;
  let base: string;
  let closeServer: () => Promise<void>;
  let touched: string[];
  const saved = { ...process.env };

  /** What Vercel's runtime adds to a request and response; either one being used would break Express. */
  function vercelHelpers(req: IncomingMessage, res: ServerResponse) {
    for (const name of ["body", "query", "cookies"]) {
      Object.defineProperty(req, name, { configurable: true, enumerable: true, get: () => (touched.push(`req.${name}`), undefined) });
    }
    for (const name of ["status", "send", "json", "redirect", "sendStatus"]) {
      (res as unknown as Record<string, unknown>)[name] = () => touched.push(`res.${name}`);
    }
  }

  before(async () => {
    database = await startDatabase();
    const { host, port, user, password, database: name } = database.db.options as unknown as Record<string, string>;
    Object.assign(process.env, { DATABASE_URL: `postgresql://${user}:${password}@${host}:${port}/${name}`, TRUST_PROXY: "1" });
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    delete process.env.RATE_LIMIT_STORE;
    delete process.env.NODE_ENV;
  });
  after(async () => {
    await closeServer?.();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await database?.stop();
  });

  const call = async (method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(8000),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: response.headers.get("content-type")?.includes("json") && text ? JSON.parse(text) : undefined };
  };

  test("a failed startup answers 503 without detail, and is retried on the next request", async () => {
    const { default: handler } = await import("../src/vercel.js");
    const saveUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    touched = [];
    const server = createServer((req, res) => (vercelHelpers(req, res), void handler(req, res)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve())));

    const failed = await call("GET", "/health");
    assert.equal(failed.status, 503);
    assert.deepEqual(failed.body, { error: "SERVICE_UNAVAILABLE" });
    assert.ok(!failed.text.includes("DATABASE_URL"));
    // Fixed, and the next request builds the application.
    process.env.DATABASE_URL = saveUrl;
    assert.equal((await call("GET", "/health")).status, 200);
  });

  test("Express runs on the plain Node request and response: Vercel's helpers are never used", async () => {
    touched = [];
    const email = `${Math.random().toString(36).slice(2)}@example.com`;
    const signup = await call("POST", "/api/auth/signup", { body: { email, password: "correct horse battery" } });
    assert.equal(signup.status, 201, signup.text);
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const me = await call("GET", "/api/auth/me", { headers: { cookie } });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, email);
    assert.equal((await call("GET", "/api/public/restaurants?city=Nowhere")).status, 422);
    assert.equal((await call("GET", "/api/nothing-here")).status, 404);
    assert.deepEqual(touched, []);
  });

  test("the MCP endpoint works through it: eight tools, bearer authentication, strict protocol version", async () => {
    const token = (await call("POST", "/api/eval/token", { body: { diet: "veg", allergens: [], city: "Bengaluru" } })).body.token as string;
    const headers = { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" };
    const rpc = (method: string, extra: Record<string, string> = {}) => call("POST", "/mcp", { headers: { ...headers, ...extra }, body: { jsonrpc: "2.0", id: 1, method } });
    const tools = await rpc("tools/list");
    assert.equal(tools.status, 200);
    assert.equal(tools.body.result.tools.length, 8);
    assert.equal((await call("POST", "/mcp", { headers: { accept: headers.accept }, body: { jsonrpc: "2.0", id: 1, method: "ping" } })).status, 401);
    assert.equal((await rpc("ping", { "mcp-protocol-version": "1999-01-01" })).status, 400);
    assert.equal((await rpc("ping", { "mcp-protocol-version": "2025-06-18" })).status, 200);
    assert.equal((await call("GET", "/mcp", { headers })).status, 405);
    assert.deepEqual(touched, []);
  });

  test("rate limits are counted in the database", async () => {
    const { rows } = await database.db.query<{ bucket: string }>("SELECT DISTINCT bucket FROM rate_limits");
    const buckets = rows.map((row) => row.bucket);
    for (const bucket of ["signup", "evalToken", "mcp", "mcpFailedAuth"]) assert.ok(buckets.includes(bucket), bucket);
  });

  test("a missing chat key is a plain 503 for chat only; nothing else changes", async () => {
    const signup = await call("POST", "/api/auth/signup", { body: { email: `${Math.random().toString(36).slice(2)}@example.com`, password: "correct horse battery" } });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const chat = await call("POST", "/api/chat/conversations", { headers: { cookie }, body: {} });
    assert.deepEqual([chat.status, chat.body.error], [503, "AGENT_NOT_CONFIGURED"]);
  });
});

describe("the rewrite's own query parameter", () => {
  const after = (url: string) => {
    const req = { url } as IncomingMessage;
    withoutRewriteParam(req);
    return req.url;
  };
  test("the parameter Vercel adds for the matched path is removed, and nothing else is", () => {
    assert.equal(after("/api/public/restaurants?city=Bengaluru&limit=12&offset=0&path=public%2Frestaurants"), "/api/public/restaurants?city=Bengaluru&limit=12&offset=0");
    assert.equal(after("/api/public/restaurants/R001/menu?path=public/restaurants/R001/menu"), "/api/public/restaurants/R001/menu");
    assert.equal(after("/mcp/x?path=x"), "/mcp/x");
  });
  test("a path the client chose, and any other parameter, is left for validation", () => {
    assert.equal(after("/api/public/restaurants?city=Bengaluru&path=evil"), "/api/public/restaurants?city=Bengaluru&path=evil");
    assert.equal(after("/api/public/restaurants?city=Bengaluru&bogus=1"), "/api/public/restaurants?city=Bengaluru&bogus=1");
    assert.equal(after("/health?path=health"), "/health?path=health");
  });
});
