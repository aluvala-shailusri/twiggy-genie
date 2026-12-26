/**
 * Runs one connection-loss scenario in its own process, started by transaction.test.ts.
 * It installs no process-level error handlers, so an unhandled client error ends it
 * with a non-zero exit code instead of taking the test runner with it.
 */
import assert from "node:assert/strict";
import { createPool, transaction } from "../src/db/pool.js";

const url = process.env.PROBE_DATABASE_URL!;
const admin = createPool(url);
const db = createPool(url);
// One connection, so a broken client that was returned to the pool would be handed out again.
db.options.max = 1;
db.options.connectionTimeoutMillis = 5_000;

const released: boolean[] = [];
let errorEvents = 0;
db.on("release", (discard: unknown) => released.push(Boolean(discard)));

const failure = new Error("application failure");
let pid = 0;

/** Ends the backend and waits until the client has seen its socket close. */
async function terminate(client: import("pg").PoolClient) {
  // Not events.once(), which would add an error listener of its own and hide a missing one.
  const closed = new Promise<void>((resolve) => client.once("end", () => resolve()));
  await admin.query("SELECT pg_terminate_backend($1)", [pid]);
  await closed;
}

const scenarios: Record<string, () => Promise<void>> = {
  async "between-queries"() {
    await assert.rejects(
      transaction(db, async (client) => {
        await begin(client);
        await terminate(client);
        await client.query("SELECT 1");
      }),
      /not queryable/,
    );
    // The server's FATAL message and then the closed socket are reported separately.
    assert.ok(errorEvents >= 2, `expected repeated error events, saw ${errorEvents}`);
  },

  async "before-commit"() {
    await assert.rejects(
      transaction(db, async (client) => {
        await begin(client);
        await terminate(client);
        return "not committed";
      }),
      /not queryable/,
    );
  },

  async "application-error"() {
    await assert.rejects(
      transaction(db, async (client) => {
        await begin(client);
        await terminate(client);
        throw failure;
      }),
      (error) => error === failure,
    );
  },

  async "during-query"() {
    await assert.rejects(
      transaction(db, async (client) => {
        await begin(client);
        await client.query("SELECT pg_terminate_backend(pg_backend_pid()), pg_sleep(30)");
      }),
      (error: { code?: string }) => error.code === "57P01",
    );
  },

  async "during-commit"() {
    await assert.rejects(
      transaction(db, async (client) => {
        await begin(client);
        // Its deferred trigger ends this backend while COMMIT is running.
        await client.query("INSERT INTO commit_killer DEFAULT VALUES");
      }),
      (error: { code?: string }) => error.code === "57P01",
    );
  },

  /** An error reported in the same turn as the checkout, before any await resumes. */
  async "at-checkout"() {
    const connect = db.connect.bind(db) as (callback?: unknown) => unknown;
    const report = (client: import("pg").PoolClient) => client.emit("error", new Error("lost at checkout"));
    db.connect = ((callback?: (...args: any[]) => void) => {
      db.connect = connect as typeof db.connect;
      if (callback) {
        return connect((error: unknown, client: import("pg").PoolClient, done: unknown) => {
          callback(error, client, done);
          report(client);
        });
      }
      return (connect() as Promise<import("pg").PoolClient>).then((client) => (report(client), client));
    }) as typeof db.connect;

    await transaction(db, async (client) => {
      pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    });
  },
};

async function begin(client: import("pg").PoolClient) {
  const emit = client.emit;
  client.emit = function (this: typeof client, event: string | symbol, ...args: unknown[]) {
    if (event === "error") errorEvents++;
    return (emit as (...a: unknown[]) => boolean).apply(this, [event, ...args]);
  } as typeof client.emit;
  pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  await client.query("UPDATE scratch SET value = 'lost' WHERE id = 1");
}

try {
  await scenarios[process.argv[2]!]!();

  // The broken client was released once, for destruction.
  assert.deepEqual(released, [true]);
  assert.equal(db.totalCount, 0);

  await transaction(db, async (client) => {
    assert.notEqual((await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid, pid);
    // Fails instead of hanging if the dead transaction still holds the row.
    await client.query("SET LOCAL lock_timeout = '5s'");
    assert.equal((await client.query("SELECT value FROM scratch WHERE id = 1")).rows[0].value, "original");
  });
  assert.deepEqual(released, [true, false]);
  assert.deepEqual([db.totalCount, db.idleCount, db.waitingCount], [1, 1, 0]);
  process.stdout.write("probe passed");
} finally {
  await db.end();
  await admin.end();
}
