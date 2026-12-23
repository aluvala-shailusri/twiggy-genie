import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { createApp, type AppOptions } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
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
    persistent: false,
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
      await db.end();
      await server.stop();
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    },
  };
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
    });
    const text = await response.text();
    const isJson = response.headers.get("content-type")?.includes("json");
    return { status: response.status, headers: response.headers, text, body: isJson ? JSON.parse(text) : undefined };
  }

  return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}
