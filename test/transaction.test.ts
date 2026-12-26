import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, beforeEach, describe, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { transaction, type Db } from "../src/db/pool.js";
import { startDatabase } from "./helpers.js";

describe("transaction connection cleanup against PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof startDatabase>>;

  before(async () => {
    database = await startDatabase();
    await database.db.query("CREATE TABLE scratch (id int PRIMARY KEY, value text NOT NULL)");
    await database.db.query(`
      CREATE TABLE commit_killer (id serial PRIMARY KEY);
      CREATE FUNCTION kill_own_backend() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(30); RETURN NULL; END $$;
      CREATE CONSTRAINT TRIGGER kill_at_commit AFTER INSERT ON commit_killer
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kill_own_backend();
    `);
  });
  after(() => database?.stop());
  beforeEach(() => database.db.query("TRUNCATE scratch; INSERT INTO scratch VALUES (1, 'original')"));

  /** A one-connection pool: the next checkout reuses any returned client, and a leaked one blocks it. */
  function singlePool(t: TestContext) {
    const { options } = database.db;
    // pg-pool hides the password from enumeration, so it is copied by name.
    const pool = new pg.Pool({ ...options, password: options.password, max: 1, connectionTimeoutMillis: 5_000 });
    t.after(() => pool.end());
    const log = { acquired: 0, released: [] as boolean[] };
    pool.on("acquire", () => log.acquired++);
    // True when the caller asked for the client to be discarded.
    pool.on("release", (discard: unknown) => log.released.push(Boolean(discard)));
    return { pool, log };
  }

  /** Makes the next matching statement on this client fail without being sent. */
  function failBeforeSending(client: pg.PoolClient, statement: string) {
    const query = client.query;
    client.query = ((...args: unknown[]) => {
      if (args[0] !== statement) return (query as (...a: unknown[]) => unknown).apply(client, args);
      client.query = query;
      return Promise.reject(new Error(`${statement} was not sent`));
    }) as pg.PoolClient["query"];
  }

  const backend = async (client: pg.PoolClient) =>
    (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
  const write = (client: pg.PoolClient, value: string) =>
    client.query("UPDATE scratch SET value = $1 WHERE id = 1", [value]);
  const stored = async (db: Db | pg.PoolClient) => (await db.query("SELECT value FROM scratch WHERE id = 1")).rows[0].value;

  async function openTransactions() {
    const { rows } = await database.db.query(
      "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'",
    );
    return rows.length;
  }

  test("a failed rollback discards the client, and nothing of its transaction survives", async (t) => {
    const { pool, log } = singlePool(t);
    const failure = new Error("application failure");
    let abandoned = 0;

    await assert.rejects(
      transaction(pool, async (client) => {
        abandoned = await backend(client);
        await write(client, "abandoned");
        failBeforeSending(client, "ROLLBACK");
        throw failure;
      }),
      (error) => error === failure,
    );
    assert.deepEqual(log, { acquired: 1, released: [true] });
    assert.equal(pool.totalCount, 0);

    await transaction(pool, async (client) => {
      assert.notEqual(await backend(client), abandoned);
      assert.equal(await stored(client), "original");
      // Fails instead of hanging if the abandoned transaction still holds the row.
      await client.query("SET LOCAL lock_timeout = '5s'");
      await write(client, "next");
    });
    assert.equal(await stored(database.db), "next");

    // The server notices the closed socket shortly after the client lets go of it.
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rowCount } = await database.db.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [abandoned]);
      if (!rowCount) break;
      await sleep(50);
    }
    const { rowCount } = await database.db.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [abandoned]);
    assert.equal(rowCount, 0);
    assert.equal(await openTransactions(), 0);
    assert.deepEqual(log, { acquired: 2, released: [true, false] });
    assert.deepEqual([pool.totalCount, pool.idleCount, pool.waitingCount], [1, 1, 0]);
  });

  test("commit and successful rollback return the same client to the pool", async (t) => {
    const { pool, log } = singlePool(t);
    const pids: number[] = [];
    const run = (work: (client: pg.PoolClient) => Promise<void>) =>
      transaction(pool, async (client) => {
        pids.push(await backend(client));
        await work(client);
      });

    await run(async (client) => void (await write(client, "committed")));
    assert.equal(await stored(database.db), "committed");

    const failure = new Error("application failure");
    await assert.rejects(
      run(async (client) => {
        await write(client, "rolled back");
        throw failure;
      }),
      (error) => error === failure,
    );

    // A COMMIT that fails is rolled back, and the confirmed rollback keeps the client.
    await assert.rejects(
      run(async (client) => {
        await write(client, "uncommitted");
        failBeforeSending(client, "COMMIT");
      }),
      /COMMIT was not sent/,
    );
    await run(async (client) => assert.equal(await stored(client), "committed"));

    assert.equal(new Set(pids).size, 1);
    assert.deepEqual(log, { acquired: 4, released: [false, false, false, false] });
    assert.equal(await openTransactions(), 0);
    assert.deepEqual([pool.totalCount, pool.idleCount, pool.waitingCount], [1, 1, 0]);
  });

  test("rolling back to a savepoint keeps the outer transaction and its client", async (t) => {
    const { pool, log } = singlePool(t);
    await transaction(pool, async (client) => {
      await write(client, "outer");
      await client.query("SAVEPOINT inner_work");
      await write(client, "inner");
      await client.query("ROLLBACK TO SAVEPOINT inner_work");
    });
    assert.equal(await stored(database.db), "outer");
    assert.deepEqual(log, { acquired: 1, released: [false] });
    assert.equal(await openTransactions(), 0);
  });

  test("a COMMIT that PostgreSQL answers with ROLLBACK is reported as a failure", async (t) => {
    const { pool, log } = singlePool(t);
    await assert.rejects(
      transaction(pool, async (client) => {
        await write(client, "aborted");
        // The error is swallowed, which leaves the transaction aborted.
        await client.query("SELECT 1 / 0").catch(() => {});
        return "looks successful";
      }),
      { message: "Transaction was rolled back instead of committed" },
    );
    assert.equal(await stored(database.db), "original");
    assert.equal(await openTransactions(), 0);
    // The transaction is over, so the healthy client is kept.
    assert.deepEqual(log, { acquired: 1, released: [false] });
    await transaction(pool, (client) => write(client, "next"));
    assert.equal(await stored(database.db), "next");
    assert.deepEqual([pool.totalCount, pool.idleCount, pool.waitingCount], [1, 1, 0]);
  });

  test("the temporary error listener does not outlive the transaction", async (t) => {
    const { pool } = singlePool(t);
    const clients = new Set<pg.PoolClient>();
    const during: number[] = [];
    const afterwards: number[] = [];
    for (const fails of [false, true, false]) {
      await transaction(pool, async (client) => {
        clients.add(client);
        during.push(client.listenerCount("error"));
        if (fails) throw new Error("application failure");
      }).catch(() => {});
      afterwards.push([...clients][0]!.listenerCount("error"));
    }
    assert.equal(clients.size, 1);
    // Ours while checked out, the pool's own while idle: neither accumulates.
    assert.deepEqual(during, [1, 1, 1]);
    assert.deepEqual(afterwards, [1, 1, 1]);
  });

  const probe = fileURLToPath(new URL("./transaction-probe.js", import.meta.url));
  for (const [scenario, name] of [
    ["between-queries", "a backend terminated between queries"],
    ["before-commit", "a backend terminated before COMMIT"],
    ["application-error", "a lost connection does not replace the application's error"],
    ["during-query", "a backend terminated during a query"],
    ["during-commit", "a backend terminated during COMMIT"],
    ["at-checkout", "an error reported at the moment of checkout"],
  ]) {
    test(`${name}: the process survives and the client is discarded`, async () => {
      const { host, port, user, password, database: dbname } = database.db.options;
      // Rejects, with the child's stderr, if the child exits non-zero or hangs.
      const { stdout } = await promisify(execFile)(process.execPath, [probe, scenario!], {
        env: { ...process.env, PROBE_DATABASE_URL: `postgresql://${user}:${password}@${host}:${port}/${dbname}` },
        timeout: 60_000,
      });
      assert.equal(stdout, "probe passed");
    });
  }
});
