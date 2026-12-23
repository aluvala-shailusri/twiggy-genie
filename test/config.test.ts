import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import pg from "pg";
import { poolConfig, type Db } from "../src/db/pool.js";
import { ConfigError, describeError } from "../src/errors.js";
import { serve } from "./helpers.js";

const SECRET = "s3cretPassw0rd";
const REMOTE = `postgresql://postgres.ref:${SECRET}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`;

/** The TLS setting `pg` will really use, after its own parsing and environment defaults. */
const effectiveSsl = (url: string) => (new pg.Client(poolConfig(url)) as unknown as { ssl: unknown }).ssl as any;

const rejects = (url: string) =>
  assert.throws(
    () => poolConfig(url),
    (error: Error) => error instanceof ConfigError && !`${error.stack}${JSON.stringify(error)}`.includes(SECRET),
  );

describe("database TLS configuration", () => {
  test("Supabase connections verify against the Supabase CA", () => {
    for (const url of [
      REMOTE,
      `${REMOTE}?sslmode=require`,
      `${REMOTE}?sslmode=verify-full`,
      REMOTE.replace("supabase.com", "SUPABASE.COM"),
    ]) {
      const ssl = effectiveSsl(url);
      assert.equal(ssl.rejectUnauthorized, true);
      assert.match(ssl.ca, /BEGIN CERTIFICATE/);
      // The default host name check must stay in place.
      assert.equal(ssl.checkServerIdentity, undefined);
    }
  });

  test("other remote hosts are verified too, and only loopback goes without TLS", () => {
    assert.deepEqual(effectiveSsl("postgresql://app:pw@db.example.com/app"), { rejectUnauthorized: true });
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      assert.equal(effectiveSsl(`postgresql://app:pw@${host}:5432/app`), false);
    }
  });

  test("environment variables cannot weaken TLS", (t) => {
    const previous = process.env.PGSSLMODE;
    process.env.PGSSLMODE = "no-verify";
    t.after(() => {
      if (previous === undefined) delete process.env.PGSSLMODE;
      else process.env.PGSSLMODE = previous;
    });
    assert.equal(effectiveSsl(REMOTE).rejectUnauthorized, true);
  });

  test("insecure or conflicting connection options are refused", () => {
    for (const query of [
      "sslmode=disable",
      "sslmode=allow",
      "sslmode=prefer",
      "sslmode=no-verify",
      "sslmode=",
      "sslmode=verify-full&sslmode=disable",
      "ssl=0",
      "ssl=false",
      "ssl=true",
      "ssl=no-verify",
      "uselibpqcompat=true&sslmode=require",
      "sslrootcert=other.crt",
      "sslcert=client.crt",
      "sslnegotiation=direct",
      "host=evil.example",
      "port=1",
      "SSLMODE=disable",
    ]) {
      rejects(`${REMOTE}?${query}`);
    }
    rejects(`postgresql://app:${SECRET}@localhost/app?sslmode=require`);
  });

  test("malformed URLs are refused without quoting them", () => {
    for (const url of [
      `${SECRET}`,
      `postgresql://user:${SECRET}@[bad`,
      `postgresql://user:${SECRET}%zz@db.example.com/app`,
      `postgresql://user:${SECRET}#x@db.example.com/app`,
      `mysql://user:${SECRET}@db.example.com/app`,
      `postgresql:///app?password=${SECRET}`,
    ]) {
      rejects(url);
    }
  });
});

describe("error sanitization", () => {
  const LEAKY = `failed for postgresql://u:${SECRET}@h/db token tg_mcp_abc123 password=${SECRET} Bearer xyz987`;
  const assertClean = (text: string) => {
    for (const secret of [SECRET, "tg_mcp_abc123", "xyz987"]) assert.ok(!text.includes(secret), text);
  };

  test("error messages are never logged, only predefined descriptions", () => {
    assertClean(describeError(new Error(LEAKY)));
    const data = Object.assign(new Error(`invalid input: "${SECRET}"`), { severity: "ERROR", code: "22P02" });
    assert.equal(describeError(data), "Unexpected error");
    const auth = Object.assign(new Error("x"), { severity: "FATAL", code: "28P01" });
    assert.match(describeError(auth), /password authentication failed/);
  });

  test("an unexpected failure leaks nothing into the response or the log", async (t) => {
    const logged: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => logged.push(args.join(" ")));
    const db = { query: () => Promise.reject(new Error(LEAKY)) } as unknown as Db;
    const app = await serve({ db });
    t.after(() => app.close());

    const response = await app.call("GET", "/api/profile", { headers: { cookie: "tg_session=anything" } });
    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { error: "INTERNAL_ERROR" });
    assert.equal(logged.length, 1);
    assertClean(logged[0]!);
  });

  test("invalid proxy hops and speed settings stop startup", () => {
    for (const [name, value] of [
      ["TRUST_PROXY", "-1"], ["TRUST_PROXY", "1.5"], ["TRUST_PROXY", "invalid"],
      ["DELIVERY_SPEED_KMH", "0"], ["ORDER_SIMULATION_SPEED", "Infinity"],
    ] as const) {
      const run = spawnSync(process.execPath, [fileURLToPath(new URL("../src/server.js", import.meta.url))], {
        env: { ...process.env, DATABASE_URL: "postgresql://app:pw@localhost/app", PORT: "0", [name]: value },
        encoding: "utf8", timeout: 5000,
      });
      assert.equal(run.status, 1);
      assert.match(run.stderr, new RegExp(name));
    }
  });

  test("server, migration and importer startup do not print the connection string", () => {
    for (const script of ["../src/server.js", "../src/db/migrate.js", "../src/db/seed.js"]) {
      for (const url of [`postgresql://u:${SECRET}@[bad`, `${REMOTE}?sslmode=disable`]) {
        const run = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], {
          env: { ...process.env, DATABASE_URL: url, PORT: "0" },
          encoding: "utf8",
          timeout: 30_000,
        });
        const output = run.stdout + run.stderr;
        assert.equal(run.status, 1, output);
        assert.match(output, /failed: DATABASE_URL/);
        assert.ok(!output.includes(SECRET) && !output.includes("pooler.supabase.com"));
      }
    }
  });
});
