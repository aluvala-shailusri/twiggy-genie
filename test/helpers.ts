import assert from "node:assert/strict";
import { execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import EmbeddedPostgres from "embedded-postgres";
import type pg from "pg";
import { createApp, type AppOptions } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { createPool, type Db } from "../src/db/pool.js";

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
}

/** Waits for `promise`, but fails instead of hanging when it does not settle in time. */
export async function within<T>(promise: Promise<T>, label: string, ms = 10_000): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(ms, undefined, { signal: timer.signal }).then(() => assert.fail(`timed out: ${label}`)),
    ]);
  } finally {
    timer.abort();
  }
}

/**
 * On Windows the library force-kills the postmaster and waits for that one process, while its
 * backends may still hold files. A `pg_ctl` shutdown is orderly, and the child's `close` event
 * follows only once every process that inherited its pipes has exited.
 */
async function stopServer(server: EmbeddedPostgres, data: string) {
  const handle = server as unknown as { process?: ChildProcess };
  const child = handle.process;
  if (process.platform !== "win32" || !child) return server.stop();
  const platformBinaries = "@embedded-postgres/windows-x64";
  const { pg_ctl } = (await import(platformBinaries)) as { pg_ctl: string };
  const closed = once(child, "close");
  await promisify(execFile)(pg_ctl, ["stop", "-D", data, "-m", "fast", "-w", "-t", "30"]);
  await within(closed, "PostgreSQL and its backends to exit", 30_000);
  // Already stopped: the library's exit hook must not wait for it again.
  handle.process = undefined;
}

/** A throwaway local PostgreSQL server. Tests never read DATABASE_URL. */
export async function startDatabase(populatedM1 = false) {
  const directory = await mkdtemp(join(tmpdir(), "twiggy-test-"));
  const password = randomBytes(16).toString("hex");
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir: join(directory, "data"),
    port,
    user: "postgres",
    password,
    // The directory is removed here, after every process has gone, and not by the library.
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();
  const db = createPool(`postgresql://postgres:${password}@127.0.0.1:${port}/postgres`);
  if (populatedM1) {
    await db.query(await readFile(new URL("../../migrations/001_init.sql", import.meta.url), "utf8"));
    await db.query(`
      CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO schema_migrations(name) VALUES ('001_init.sql');
      WITH account AS (INSERT INTO users(source) VALUES ('eval') RETURNING id)
      INSERT INTO profiles(user_id, city, diet, allergens, default_budget_paise)
        SELECT id, 'Mumbai', 'veg', ARRAY['soy'], 12345 FROM account;
    `);
  }
  const applied = await migrate(db);

  return {
    db,
    applied,
    async stop() {
      try {
        // Never resolves while a client is still checked out; stopping the server ends that.
        await within(db.end(), "closing the database pool");
      } finally {
        await stopServer(server, join(directory, "data"));
        // Antivirus or indexing can still hold a file for a moment. A failure after that is thrown.
        await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
      }
    },
  };
}

/**
 * `connect` for a stand-in pool: a real checkout, with `overrides` replacing some of the
 * client's methods. It takes a callback, as `transaction` calls it.
 */
export function connectThrough(db: Db, overrides: (client: pg.PoolClient) => object) {
  return (callback: (error: Error | undefined, client?: object) => void) =>
    db.connect((error, client) =>
      callback(error, client && {
        query: client.query.bind(client),
        release: (discard?: Error | boolean) => client.release(discard),
        on: client.on.bind(client),
        removeListener: client.removeListener.bind(client),
        ...overrides(client),
      }),
    );
}

export async function serve(options: AppOptions) {
  const server = createApp(options).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...init.headers,
      },
      body: typeof init.body === "string" ? init.body : JSON.stringify(init.body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    const isJson = response.headers.get("content-type")?.includes("json");
    return { status: response.status, headers: response.headers, text, body: isJson ? JSON.parse(text) : undefined };
  }

  const close = () =>
    new Promise((resolve) => {
      server.close(resolve);
      // A test that failed midway can leave connections that would never end by themselves.
      server.closeAllConnections();
    });

  return { base, call, close };
}
