import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { connect } from "node:net";
import { after, before, describe, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import type { AppOptions } from "../src/app.js";
import type { Db } from "../src/db/pool.js";
import { DEFAULT_LIMITS } from "../src/routes/api.js";
import { sanitize } from "../src/routes/mcp.js";
import { serve, startDatabase } from "./helpers.js";

const EVAL_BODY = { diet: "veg", allergens: [], city: "Bengaluru", budget: 500 };
const TOOL_NAMES = [
  "search_restaurants",
  "get_menu",
  "view_cart",
  "add_to_cart",
  "preview_order",
  "place_order",
  "track_order",
  "cancel_order",
];
const ACCEPT = "application/json, text/event-stream";
const generous = { windowMs: 60_000, limit: 10_000 };
const LIMITS = { signup: generous, evalToken: generous, mcp: generous, mcpFailedAuth: generous };

const rpc = (method: string, params?: unknown, id: number | string = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params === undefined ? {} : { params }),
});
const initialize = (protocolVersion: string) =>
  rpc("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } });

describe("MCP transport", () => {
  let database: Awaited<ReturnType<typeof startDatabase>>;
  let app: Awaited<ReturnType<typeof serve>>;

  before(async () => {
    database = await startDatabase();
    app = await serve({ db: database.db, limits: LIMITS });
  });
  after(async () => {
    await app?.close();
    await database?.stop();
  });

  const newToken = async (server = app) =>
    (await server.call("POST", "/api/eval/token", { body: EVAL_BODY })).body.token as string;
  const headers = (token: string, extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${token}`,
    accept: ACCEPT,
    ...extra,
  });
  const post = (token: string, body: unknown, extra: Record<string, string> = {}, server = app) =>
    server.call("POST", "/mcp", { body, headers: headers(token, extra) });

  async function start(t: TestContext, options: Partial<AppOptions>) {
    const server = await serve({ db: database.db, limits: LIMITS, ...options });
    t.after(() => server.close());
    return server;
  }

  test("the official SDK client connects, pings, lists the tools and gets a safe tool error", async (t) => {
    const token = await newToken();
    const client = new Client({ name: "test", version: "1" });
    t.after(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${app.base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    assert.equal(client.getServerVersion()?.name, "twiggy-genie");
    assert.deepEqual(client.getServerCapabilities(), { tools: {} });
    await client.ping();
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), TOOL_NAMES);
    await assert.rejects(client.callTool({ name: "refund_order", arguments: {} }), { code: -32602 });
  });

  test("initialize negotiates the protocol version and creates no session", async () => {
    const token = await newToken();
    for (const [requested, expected] of [
      [LATEST_PROTOCOL_VERSION, LATEST_PROTOCOL_VERSION],
      ["2024-11-05", "2024-11-05"],
      ["1999-01-01", LATEST_PROTOCOL_VERSION],
    ] as const) {
      const response = await post(token, initialize(requested));
      assert.equal(response.status, 200, response.text);
      assert.match(response.headers.get("content-type")!, /application\/json/);
      assert.equal(response.headers.get("mcp-session-id"), null);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.body.result.protocolVersion, expected);
    }
    const notified = await post(token, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notified.status, 202);
    assert.equal(notified.text, "");
    assert.deepEqual((await post(token, rpc("ping"))).body, { jsonrpc: "2.0", id: 1, result: {} });
  });

  test("tools/list has the eight tools and any other name is unknown", async () => {
    const token = await newToken();
    const { tools } = (await post(token, rpc("tools/list"))).body.result;
    assert.deepEqual(tools.map((tool: { name: string }) => tool.name), TOOL_NAMES);
    for (const name of ["refund_order", "update_profile", "constructor", "x'; DROP TABLE users;--"]) {
      const response = await post(token, rpc("tools/call", { name, arguments: { userId: "someone" } }));
      assert.deepEqual(response.body, { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool" } });
    }
  });

  test("unknown methods and invalid parameters get fixed errors", async () => {
    const token = await newToken();
    const unknown = await post(token, rpc("resources/list"));
    assert.deepEqual(unknown.body.error, { code: -32601, message: "Method not found" });
    for (const body of [rpc("initialize", {}), rpc("tools/call", {}), rpc("tools/call", { name: 7 })]) {
      const response = await post(token, body);
      assert.deepEqual(response.body.error, { code: -32602, message: "Invalid params" }, response.text);
    }
  });

  test("malformed messages, batches, wrong media types and large bodies are refused", async () => {
    const token = await newToken();
    const cases: [unknown, Record<string, string>, number, number][] = [
      ['{"jsonrpc":', {}, 400, -32700],
      ['"text"', {}, 400, -32600],
      [{}, {}, 400, -32600],
      [{ hello: "world" }, {}, 400, -32600],
      [{ jsonrpc: "1.0", id: 1, method: "ping" }, {}, 400, -32600],
      [[rpc("ping", undefined, 1), rpc("ping", undefined, 2)], {}, 400, -32600],
      [[], {}, 400, -32600],
      [rpc("ping", { pad: "x".repeat(17_000) }), {}, 413, -32600],
      [rpc("ping"), { "content-type": "text/plain" }, 415, -32600],
      [rpc("ping"), { "content-type": "application/json; charset=latin1" }, 415, -32600],
      [rpc("ping"), { accept: "application/json" }, 406, -32000],
      [rpc("ping"), { "mcp-protocol-version": "1999-01-01" }, 400, -32000],
    ];
    for (const [body, extra, status, code] of cases) {
      const response = await post(token, body, extra);
      const label = `${JSON.stringify(body)?.slice(0, 60)} ${JSON.stringify(extra)}`;
      assert.equal(response.status, status, label);
      assert.equal(response.body.error.code, code, label);
      assert.doesNotMatch(response.text, /stack|node_modules|SyntaxError|zod/i, label);
    }
  });

  test("paths below /mcp run nothing, even with a valid token", async (t) => {
    const token = await newToken();
    const connected = t.mock.method(Server.prototype, "connect");
    for (const path of ["/mcp/extra", "/mcp/extra/", "/mcp/mcp", "/mcp//", "/mcp/%2F", "/mcp/a/b?x=1"]) {
      for (const method of ["POST", "GET", "DELETE"]) {
        const response = await app.call(method, path, {
          ...(method === "POST" ? { body: rpc("tools/list") } : {}),
          headers: headers(token),
        });
        assert.equal(response.status, 404, `${method} ${path}`);
        assert.deepEqual(response.body, { error: "NOT_FOUND" });
        assert.equal(response.headers.get("location"), null);
      }
    }
    assert.equal(connected.mock.callCount(), 0);
    // The endpoint itself is unaffected, with or without a trailing slash or a query.
    for (const path of ["/mcp", "/mcp/", "/mcp?x=1"]) {
      const response = await app.call("POST", path, { body: rpc("ping"), headers: headers(token) });
      assert.equal(response.status, 200, path);
    }
  });

  test("only POST is allowed", async () => {
    const token = await newToken();
    for (const method of ["GET", "DELETE", "PUT", "PATCH", "OPTIONS"]) {
      const response = await app.call(method, "/mcp", { headers: headers(token) });
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get("allow"), "POST");
    }
  });

  test("missing, malformed, invalid, revoked and expired tokens and session cookies are refused", async () => {
    const signup = await app.call("POST", "/api/auth/signup", {
      body: { email: "mcp@example.com", password: "correct horse battery" },
    });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const create = async () => (await app.call("POST", "/api/mcp-tokens", { headers: { cookie } })).body;
    const [revoked, expired] = [await create(), await create()];
    assert.equal((await post(revoked.token, rpc("ping"))).status, 200);
    await app.call("DELETE", `/api/mcp-tokens/${revoked.id}`, { headers: { cookie } });
    await database.db.query("UPDATE mcp_tokens SET expires_at = now() - interval '1 second' WHERE id = $1", [
      expired.id,
    ]);

    const attempts: Record<string, string>[] = [
      {},
      { cookie },
      { authorization: "Bearer" },
      { authorization: "Basic abc" },
      { authorization: "Bearer tg_mcp_forged" },
      { authorization: `Bearer ${cookie.split("=")[1]}` },
      { authorization: `Bearer ${revoked.token}` },
      { authorization: `Bearer ${expired.token}` },
    ];
    for (const attempt of attempts) {
      for (const body of [initialize(LATEST_PROTOCOL_VERSION), rpc("tools/list")]) {
        const response = await app.call("POST", "/mcp", { body, headers: { accept: ACCEPT, ...attempt } });
        assert.equal(response.status, 401, JSON.stringify(attempt));
        assert.equal(response.headers.get("www-authenticate"), "Bearer");
        assert.deepEqual(response.body, { error: "UNAUTHENTICATED" });
      }
    }
  });

  test("revoking or exhausting one user's token leaves another user's working", async (t) => {
    const server = await start(t, { limits: { ...LIMITS, mcp: { windowMs: 60_000, limit: 3 } } });
    const [alice, bob] = [await newToken(server), await newToken(server)];
    for (let i = 0; i < 3; i++) assert.equal((await post(alice, rpc("ping"), {}, server)).status, 200);
    const over = await post(alice, rpc("ping"), {}, server);
    assert.equal(over.status, 429);
    assert.equal(over.body.error, "RATE_LIMIT_EXCEEDED");
    assert.ok(Number(over.headers.get("retry-after")) > 0);
    assert.equal((await post(bob, rpc("ping"), {}, server)).status, 200);

    await database.db.query("UPDATE mcp_tokens SET revoked_at = now() WHERE hashed_token = $1", [
      createHash("sha256").update(alice).digest("hex"),
    ]);
    assert.equal((await post(alice, rpc("ping"), {}, server)).status, 401);
    assert.equal((await post(bob, rpc("ping"), {}, server)).status, 200);
  });

  test("repeated bad tokens are limited; other refusals do not count towards it", async (t) => {
    const server = await start(t, { limits: { ...LIMITS, mcpFailedAuth: { windowMs: 60_000, limit: 3 } } });
    const token = await newToken(server);
    for (let i = 0; i < 6; i++) {
      assert.equal((await server.call("GET", "/mcp", { headers: headers(token) })).status, 405);
    }
    for (let i = 0; i < 3; i++) assert.equal((await post(`bad-${i}`, rpc("ping"), {}, server)).status, 401);
    const blocked = await post("bad-again", rpc("ping"), {}, server);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
    // The limit is by address, so it also holds back a good token until the window ends.
    assert.equal((await post(token, rpc("ping"), {}, server)).status, 429);
  });

  test("default limits", () => {
    assert.deepEqual(
      [DEFAULT_LIMITS.mcp, DEFAULT_LIMITS.mcpFailedAuth],
      [
        { windowMs: 60_000, limit: 300 },
        { windowMs: 60_000, limit: 100 },
      ],
    );
  });

  /** `fetch` cannot set Host, so these go through node:http. */
  function raw(server: typeof app, token: string, extra: Record<string, string | string[]> = {}) {
    return new Promise<{ status: number; body: any }>((resolve, reject) => {
      const outgoing = request(
        `${server.base}/mcp`,
        {
          method: "POST",
          headers: { ...headers(token), "content-type": "application/json", ...extra },
          signal: AbortSignal.timeout(10_000),
        },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(text) }));
        },
      );
      outgoing.on("error", reject);
      outgoing.end(JSON.stringify(rpc("ping")));
    });
  }

  test("only allowlisted origins pass; a request without Origin does", async (t) => {
    const token = await newToken();
    assert.equal((await post(token, rpc("ping"))).status, 200);
    // Even the server's own origin has to be listed.
    for (const origin of ["https://evil.example", "null", "not a url", "", app.base]) {
      const response = await post(token, rpc("ping"), { origin });
      assert.equal(response.status, 403, origin);
      assert.deepEqual(response.body, { error: "CROSS_ORIGIN_REQUEST" });
      assert.equal(response.headers.get("access-control-allow-origin"), null);
    }
    const server = await start(t, { allowedOrigins: ["https://app.example.com"] });
    assert.equal((await post(token, rpc("ping"), { origin: "https://app.example.com" }, server)).status, 200);
    for (const origin of [
      "http://app.example.com",
      "https://app.example.com:8443",
      "https://app.example.com.evil.example",
      "https://app.example.com/",
      "https://app.example.com, https://evil.example",
    ]) {
      assert.equal((await post(token, rpc("ping"), { origin }, server)).status, 403, origin);
    }
  });

  test("outside production, loopback and listed hosts pass and spoofed ones do not", async (t) => {
    const token = await newToken();
    const server = await start(t, { allowedHosts: ["Twiggy.example.com", "pinned.example.com:8443"] });
    for (const host of [
      "localhost",
      "127.0.0.1:1",
      "[::1]:3000",
      "twiggy.example.com",
      "TWIGGY.EXAMPLE.COM:443",
      "pinned.example.com:8443",
    ]) {
      assert.equal((await raw(server, token, { host })).status, 200, host);
    }
    for (const host of [
      "evil.example",
      "twiggy.example.com.evil.example",
      "eviltwiggy.example.com",
      "twiggy.example.com.",
      "twiggy.example.com@evil.example",
      "evil.example@twiggy.example.com",
      "localhost.evil.example",
      "localhost/path",
      "pinned.example.com",
      "pinned.example.com:9000",
    ]) {
      const response = await raw(server, token, { host });
      assert.equal(response.status, 403, host);
      assert.deepEqual(response.body, { error: "UNTRUSTED_HOST" });
    }
    // node:http fills in an empty Host, and cannot repeat one.
    for (const lines of ["Host:\r\n", "Host: localhost\r\nHost: evil.example\r\n"]) {
      const socket = connect(Number(new URL(server.base).port), "127.0.0.1");
      t.after(() => socket.destroy());
      socket.write(`POST /mcp HTTP/1.1\r\n${lines}Content-Length: 0\r\nConnection: close\r\n\r\n`);
      const [reply] = await once(socket, "data", { signal: AbortSignal.timeout(10_000) });
      assert.match(String(reply), /^HTTP\/1\.1 403 [\s\S]*UNTRUSTED_HOST/, lines);
    }
  });

  test("production trusts only the listed hosts, and none when the list is empty", async (t) => {
    const token = await newToken();
    const listed = await start(t, { production: true, allowedHosts: ["twiggy.example.com"] });
    assert.equal((await raw(listed, token, { host: "twiggy.example.com" })).status, 200);
    const empty = await start(t, { production: true });
    for (const server of [listed, empty]) {
      for (const host of ["localhost", "127.0.0.1", "[::1]", "evil.example"]) {
        assert.equal((await raw(server, token, { host })).status, 403, host);
      }
    }
  });

  test("forwarded headers cannot vouch for a host, with or without a trusted proxy", async (t) => {
    const token = await newToken();
    for (const trustProxy of [0, 1]) {
      const server = await start(t, { trustProxy, allowedHosts: ["twiggy.example.com"] });
      const spoofed = await raw(server, token, {
        host: "evil.example",
        "x-forwarded-host": "twiggy.example.com",
        forwarded: "host=twiggy.example.com",
      });
      assert.equal(spoofed.status, 403);
      // Nor can they disqualify a trusted one.
      assert.equal((await raw(server, token, { "x-forwarded-host": "evil.example" })).status, 200);
    }
  });

  test("X-Forwarded-For separates clients only behind a configured proxy", async (t) => {
    for (const [trustProxy, second] of [[0, 429], [1, 401]] as const) {
      const server = await start(t, { trustProxy, limits: { ...LIMITS, mcpFailedAuth: { windowMs: 60_000, limit: 1 } } });
      const from = (address: string) => post("bad", rpc("ping"), { "x-forwarded-for": address }, server);
      assert.equal((await from("203.0.113.1")).status, 401);
      assert.equal((await from("203.0.113.2")).status, second, `trustProxy ${trustProxy}`);
    }
  });

  test("tokens of one user share one rate limit", async (t) => {
    const server = await start(t, { limits: { ...LIMITS, mcp: { windowMs: 60_000, limit: 3 } } });
    const signup = await server.call("POST", "/api/auth/signup", {
      body: { email: "shared@example.com", password: "correct horse battery" },
    });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const create = async () =>
      (await server.call("POST", "/api/mcp-tokens", { headers: { cookie } })).body.token as string;
    const [first, second] = [await create(), await create()];
    assert.notEqual(first, second);
    for (const token of [first, second, first]) {
      assert.equal((await post(token, rpc("ping"), {}, server)).status, 200);
    }
    for (const token of [second, first]) {
      assert.equal((await post(token, rpc("ping"), {}, server)).status, 429);
    }
  });

  test("JSON-RPC errors distinguish parse errors, invalid requests, parameters and methods", async () => {
    const token = await newToken();
    for (const scalar of ['"text"', "7", "true", "false", "null"]) {
      const response = await post(token, scalar);
      assert.equal(response.status, 400, scalar);
      assert.deepEqual(response.body, { jsonrpc: "2.0", error: { code: -32600, message: "Invalid request" }, id: null });
    }
    for (const invalid of [
      { jsonrpc: "2.0", id: 1, method: 7 },
      { jsonrpc: "2.0", id: null, method: "ping" },
      { jsonrpc: "2.0", id: 1.5, method: "ping" },
      { ...rpc("ping"), extra: true },
      rpc("ping", "scalar"),
      rpc("ping", null),
    ]) {
      const response = await post(token, invalid);
      assert.equal(response.body.error.code, -32600, JSON.stringify(invalid));
    }
    for (const [body, code, message] of [
      [rpc("ping", [1], "a"), -32602, "Invalid params"],
      [rpc("tools/list", [], "a"), -32602, "Invalid params"],
      [rpc("tools/call", { name: "x", _meta: 5 }, "a"), -32602, "Invalid params"],
      [rpc("resources/list", [1], "a"), -32601, "Method not found"],
      [rpc("resources/list", {}, "a"), -32601, "Method not found"],
    ] as const) {
      const response = await post(token, body);
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.deepEqual(response.body, { jsonrpc: "2.0", id: "a", error: { code, message } });
    }
  });

  test("an empty body is a parse error, however it is framed", async (t) => {
    const token = await newToken();
    const expected = { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null };
    for (const body of [undefined, "", "   "]) {
      const response = await post(token, body, { "content-type": "application/json" });
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.deepEqual(response.body, expected);
    }
    // No Content-Length at all, and a chunked body with no chunks.
    for (const framing of ["", "Transfer-Encoding: chunked\r\n"]) {
      const socket = connect(Number(new URL(app.base).port), "127.0.0.1");
      t.after(() => socket.destroy());
      let reply = "";
      socket.on("data", (chunk) => (reply += chunk));
      socket.write(
        `POST /mcp HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nAccept: ${ACCEPT}\r\n` +
          `Content-Type: application/json\r\nConnection: close\r\n${framing}\r\n${framing ? "0\r\n\r\n" : ""}`,
      );
      await once(socket, "close", { signal: AbortSignal.timeout(10_000) });
      assert.match(reply, /^HTTP\/1\.1 400 [\s\S]*-32700/, framing);
    }
  });

  // SDK 1.32.3 skips its own header check on initialize, so the router makes it: an unsupported version named in
  // the header is refused whatever the request is, and with no header the body's version is negotiated.
  test("an unsupported protocol-version header is refused, on initialize too; supported or absent ones work", async () => {
    const token = await newToken();
    for (const version of ["1999-01-01", "", "latest", "2025-06-18, 1999-01-01", "9".repeat(500)]) {
      for (const body of [initialize(LATEST_PROTOCOL_VERSION), initialize("1999-01-01"), rpc("ping"), rpc("tools/list")]) {
        const response = await post(token, body, { "mcp-protocol-version": version });
        assert.equal(response.status, 400, `${version.slice(0, 20)} ${JSON.stringify(body).slice(0, 40)}`);
        assert.equal(response.body.error.code, -32000);
        assert.match(response.body.error.message, /Unsupported protocol version/);
        // The offered value is not echoed back.
        assert.ok(!response.text.includes(version) || version === "");
      }
    }
    // A refused request ran nothing: the same token still works.
    assert.equal((await post(token, rpc("ping"))).status, 200);
  });

  test("every supported protocol-version header initializes and lists the eight tools", async () => {
    const token = await newToken();
    for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
      const header = { "mcp-protocol-version": version };
      const init = await post(token, initialize(version), header);
      assert.equal(init.status, 200, version);
      assert.equal(init.body.result.protocolVersion, version);
      assert.equal(init.headers.get("mcp-session-id"), null);
      const tools = await post(token, rpc("tools/list"), header);
      assert.equal(tools.status, 200, version);
      assert.equal(tools.body.result.tools.length, 8);
    }
  });

  test("without the header, initialize still negotiates from the body", async () => {
    const token = await newToken();
    for (const [requested, expected] of [
      ["2025-06-18", "2025-06-18"],
      [LATEST_PROTOCOL_VERSION, LATEST_PROTOCOL_VERSION],
      ["1999-01-01", LATEST_PROTOCOL_VERSION],
    ] as const) {
      const response = await post(token, initialize(requested));
      assert.equal(response.status, 200, response.text);
      assert.equal(response.body.result.protocolVersion, expected);
    }
  });

  test("an unsupported header is refused only after authentication", async () => {
    const response = await app.call("POST", "/mcp", {
      headers: { accept: ACCEPT, "content-type": "application/json", "mcp-protocol-version": "1999-01-01" },
      body: initialize(LATEST_PROTOCOL_VERSION),
    });
    assert.equal(response.status, 401);
  });

  test("production refuses loopback hosts and origins even when they are listed", async (t) => {
    const token = await newToken();
    const hosts = ["localhost", "app.localhost", "127.0.0.1", "127.1.2.3", "2130706433", "[::1]", "[::ffff:127.0.0.1]"];
    const origins = hosts.map((host) => new URL(`http://${host}`).origin);
    const server = await start(t, {
      production: true,
      allowedHosts: ["twiggy.example.com", ...hosts],
      allowedOrigins: ["https://app.example.com", ...origins],
    });
    for (const host of hosts) {
      const response = await raw(server, token, { host });
      assert.equal(response.status, 403, host);
      assert.deepEqual(response.body, { error: "UNTRUSTED_HOST" });
    }
    for (const origin of origins) {
      const response = await raw(server, token, { host: "twiggy.example.com", origin });
      assert.equal(response.status, 403, origin);
      assert.deepEqual(response.body, { error: "CROSS_ORIGIN_REQUEST" });
    }
    const allowed = { host: "twiggy.example.com", origin: "https://app.example.com" };
    assert.equal((await raw(server, token, allowed)).status, 200);
  });

  test("outside production a listed loopback origin passes", async (t) => {
    const token = await newToken();
    const server = await start(t, { allowedOrigins: ["http://localhost:5173"] });
    assert.equal((await post(token, rpc("ping"), { origin: "http://localhost:5173" }, server)).status, 200);
  });

  const LEAK = "password=hunter2 tg_mcp_leaked_token postgresql://u:pw@db/app";

  for (const [label, inject] of [
    [
      "SDK initialization",
      (t: TestContext) => t.mock.method(Server.prototype, "connect", () => Promise.reject(new Error(LEAK))),
    ],
    [
      "transport",
      (t: TestContext) =>
        t.mock.method(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest", () =>
          Promise.reject(new Error(LEAK)),
        ),
    ],
    [
      // The SDK catches these itself and would answer with the error's text.
      "message handling",
      (t: TestContext) => {
        const connect = Server.prototype.connect;
        t.mock.method(Server.prototype, "connect", async function (this: Server, transport: Transport) {
          await connect.call(this, transport);
          transport.onmessage = () => {
            throw new Error(LEAK);
          };
        });
      },
    ],
  ] as const) {
    test(`an unexpected ${label} exception is answered and logged without its details`, async (t) => {
      const token = await newToken();
      const logged = [
        t.mock.method(console, "error", () => {}),
        t.mock.method(console, "log", () => {}),
        t.mock.method(console, "warn", () => {}),
      ];
      inject(t);
      const response = await post(token, rpc("ping"));
      assert.equal(response.status, 500);
      assert.deepEqual(response.body, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
      assert.deepEqual(
        logged.flatMap((method) => method.mock.calls.map((call) => call.arguments)),
        [["MCP request failed:", "Unexpected error"]],
      );
    });
  }

  async function until(condition: () => boolean) {
    for (let i = 0; i < 500 && !condition(); i++) await delay(10);
    assert.ok(condition(), "timed out");
  }

  /** Sends a request over a bare socket, so that the test can drop it at any point. */
  async function open(
    t: TestContext,
    server: typeof app,
    token: string,
    body: string,
    length = Buffer.byteLength(body),
  ) {
    const socket = connect(Number(new URL(server.base).port), "127.0.0.1");
    t.after(() => socket.destroy());
    await once(socket, "connect", { signal: AbortSignal.timeout(10_000) });
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nAccept: ${ACCEPT}\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${length}\r\n\r\n${body}`,
    );
    return socket;
  }

  test("a request aborted during authentication or mid-body creates no server", async (t) => {
    let lookups = 0;
    let release = () => {};
    let held: Promise<void> | undefined;
    const queries: Promise<unknown>[] = [];
    const db = {
      query: (text: string, values?: unknown[]) => {
        lookups++;
        const query = Promise.resolve(held).then(() => database.db.query(text, values));
        queries.push(query);
        return query;
      },
    } as unknown as Db;
    const server = await start(t, { db });
    const token = await newToken();
    const logged = t.mock.method(console, "error", () => {});
    const connected = t.mock.method(Server.prototype, "connect");
    const body = JSON.stringify(rpc("ping"));

    held = new Promise((resolve) => (release = resolve));
    try {
      const early = await open(t, server, token, body);
      await until(() => lookups === 1);
      early.destroy();
      await delay(50);
      release();

      held = undefined;
      const partial = await open(t, server, token, body.slice(0, 5), body.length);
      await until(() => lookups === 2);
      await delay(50);
      partial.destroy();
      await delay(100);

      assert.equal(connected.mock.callCount(), 0);
      assert.equal(logged.mock.callCount(), 0);
      assert.equal((await post(token, rpc("ping"), {}, server)).status, 200);
    } finally {
      release();
      await Promise.allSettled(queries);
    }
  });

  test("a request aborted while being handled closes its server", async (t) => {
    const token = await newToken();
    let finish = () => {};
    const unfinished = new Promise<Response>((resolve) => (finish = () => resolve(new Response())));
    // Lets the server's handler run to its end, whether or not the test passed.
    t.after(() => finish());
    const handled = t.mock.method(
      WebStandardStreamableHTTPServerTransport.prototype,
      "handleRequest",
      () => unfinished,
    );
    const closed = t.mock.method(Server.prototype, "close");
    const socket = await open(t, app, token, JSON.stringify(rpc("ping")));
    await until(() => handled.mock.callCount() === 1);
    assert.equal(closed.mock.callCount(), 0);
    socket.destroy();
    await until(() => closed.mock.callCount() === 1);
  });

  test("concurrent requests with the same ids are answered independently", async () => {
    const tokens = [await newToken(), await newToken()];
    const responses = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        post(tokens[i % 2]!, i % 4 < 2 ? rpc("ping", undefined, i % 5) : rpc("tools/list", undefined, i % 5)),
      ),
    );
    responses.forEach((response, i) => {
      assert.equal(response.status, 200, response.text);
      if (i % 4 >= 2) response.body.result.tools = response.body.result.tools.length;
      assert.deepEqual(response.body, { jsonrpc: "2.0", id: i % 5, result: i % 4 < 2 ? {} : { tools: TOOL_NAMES.length } });
    });
  });

  test("a database failure is reported and logged without its details", async (t) => {
    const secret = "password=hunter2 SELECT * FROM mcp_tokens tg_mcp_leak";
    const logged = t.mock.method(console, "error", () => {});
    const broken = {
      query: async () => {
        throw new Error(secret);
      },
    } as unknown as Db;
    const server = await start(t, { db: broken });
    const response = await post("tg_mcp_anything", rpc("ping"), {}, server);
    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments), [["MCP request failed:", "Unexpected error"]]);
  });

  test("SDK error responses lose their original message and data", () => {
    for (const [code, message] of [
      [-32603, "Internal error"],
      [-32602, "Invalid params"],
      [-32601, "Method not found"],
      [42, "Internal error"],
    ] as const) {
      const leaky = { code, message: 'relation "users" does not exist', data: { stack: "at db.ts" } };
      assert.deepEqual(sanitize({ jsonrpc: "2.0", id: 1, error: leaky }), {
        jsonrpc: "2.0",
        id: 1,
        error: { code, message },
      });
    }
  });
});
