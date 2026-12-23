import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { createPool, type Db } from "../src/db/pool.js";
import { describeError } from "../src/errors.js";
import { serve } from "./helpers.js";

// Every credential below is synthetic and contains this marker.
const MARK = "SYNTHETIC";
const PAYLOADS = [
  `{"password":"${MARK}"}`,
  `password=${MARK} ${MARK}-second ${MARK}-third`,
  `password: ${MARK}`,
  `passwd=${MARK}`,
  `passwd: ${MARK}`,
  `{"passwd":"${MARK}"}`,
  `pwd=${MARK}`,
  `PWD: '${MARK}'`,
  `token=${MARK}`,
  `token: ${MARK}`,
  `{"access_token":"${MARK}"}`,
  `authorization: Bearer ${MARK}`,
  `postgresql://app:${MARK}@db.example.com:5432/app`,
  `connect failed for postgres://postgres.ref:${MARK}%40x@aws-0.pooler.supabase.com/postgres`,
];

/** An error carrying the payload everywhere a logger might look, including nested causes. */
function hostileError(payload: string, extra: Record<string, unknown> = {}) {
  const root = new Error(payload);
  const middle = new Error(payload, { cause: root });
  const error = new Error(payload, { cause: middle });
  error.name = payload;
  error.stack = `Error: ${payload}\n    at ${payload} (file.js:1:1)`;
  return Object.assign(error, { code: payload, detail: payload, table: payload, constraint: payload }, extra);
}

function captureLogs(t: TestContext) {
  const lines: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => lines.push(format(...args)));
  }
  return lines;
}

describe("secrets never reach the logs", () => {
  test("unexpected errors are described generically", () => {
    for (const payload of PAYLOADS) {
      for (const error of [
        hostileError(payload),
        hostileError(payload, { severity: "ERROR", code: "42601x" }),
        hostileError(payload, { code: undefined }),
        { message: payload, stack: payload, cause: payload },
        payload,
      ]) {
        assert.equal(describeError(error), "Unexpected error", payload);
      }
    }
    for (const value of [undefined, null, { code: "toString" }, { code: "__proto__" }]) {
      assert.equal(describeError(value), "Unexpected error");
    }
  });

  test("a known code yields only its predefined description", () => {
    for (const payload of PAYLOADS) {
      const error = hostileError(payload, { severity: "FATAL", code: "28P01" });
      assert.equal(describeError(error), "28P01: database password authentication failed");
    }
  });

  test("request failures log one fixed line and keep the generic 500 response", async (t) => {
    const logged = captureLogs(t);
    let failure: Error | undefined;
    const db = { query: () => Promise.reject(failure) } as unknown as Db;
    const app = await serve({ db });
    t.after(() => app.close());

    for (const payload of PAYLOADS) {
      failure = hostileError(payload);
      logged.length = 0;
      const response = await app.call("GET", "/api/profile", { headers: { cookie: "tg_session=x" } });
      assert.equal(response.status, 500);
      assert.deepEqual(response.body, { error: "INTERNAL_ERROR" });
      assert.deepEqual(logged, ["Request failed: Unexpected error"]);
    }
  });

  test("idle database connection errors log one fixed line", async (t) => {
    const logged = captureLogs(t);
    // No connection is opened; the pool's own error listener is exercised directly.
    const pool = createPool("postgresql://app:pw@127.0.0.1:1/app");
    t.after(() => pool.end());
    for (const payload of PAYLOADS) {
      logged.length = 0;
      pool.emit("error", hostileError(payload), undefined as never);
      assert.deepEqual(logged, ["Database connection error: Unexpected error"]);
    }
  });

  test("uncaught errors in the server and migration processes print no stack or message", () => {
    // Throws once the script has installed its own handler.
    const preload = `const timer = setInterval(() => {
      if (!process.listenerCount("uncaughtException")) return;
      clearInterval(timer);
      const cause = new Error("password=${MARK}");
      throw new Error("token: ${MARK}", { cause });
    }, 1);`;
    for (const [script, expected] of [
      ["../src/server.js", "Startup failed: Unexpected error"],
      ["../src/db/migrate.js", "Migration failed: "],
    ] as const) {
      const run = spawnSync(
        process.execPath,
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(preload)}`,
          fileURLToPath(new URL(script, import.meta.url)),
        ],
        {
          env: { ...process.env, DATABASE_URL: `postgresql://app:${MARK}@127.0.0.1:1/app`, PORT: "0" },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      const output = run.stdout + run.stderr;
      assert.equal(run.status, 1, output);
      assert.ok(output.includes(expected), output);
      assert.ok(!output.includes(MARK) && !/\n\s+at /.test(output), output);
    }
  });
});
