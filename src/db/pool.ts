import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { ConfigError, describeError } from "../errors.js";

export type Db = pg.Pool;

// Public root certificate that signs Supabase database servers.
const supabaseCa = new URL("../../../certs/supabase-ca.crt", import.meta.url);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
// Each of these is met or exceeded by the full verification applied to remote hosts.
const VERIFIED_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);

/**
 * Turns DATABASE_URL into explicit settings. The string itself is never given to
 * `pg`, because its query parameters override the `ssl` setting and even the host.
 * Remote hosts always use verified TLS; loopback hosts use none. Error messages
 * never quote the input, which contains the password.
 */
export function poolConfig(connectionString: string): pg.PoolConfig {
  let url: URL;
  let host: string;
  let user: string;
  let password: string;
  let database: string;
  try {
    url = new URL(connectionString);
    host = decodeURIComponent(url.hostname).replace(/^\[(.*)\]$/, "$1").toLowerCase();
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new ConfigError("DATABASE_URL is not a valid URL. Percent-encode special characters in the password.");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new ConfigError("DATABASE_URL must start with postgresql://");
  }
  if (!host || host.includes("/") || !user || url.hash) {
    throw new ConfigError(
      "DATABASE_URL needs a user and a host name, with special characters in the password percent-encoded.",
    );
  }

  const local = LOOPBACK_HOSTS.has(host);
  for (const [key, value] of url.searchParams) {
    if (key !== "sslmode") {
      throw new ConfigError("DATABASE_URL may carry no query option other than sslmode. Remove the others.");
    }
    if (local ? value !== "disable" : !VERIFIED_SSL_MODES.has(value)) {
      throw new ConfigError(
        local
          ? "DATABASE_URL asks for TLS on a local database, which is not supported. Remove sslmode."
          : "DATABASE_URL has an sslmode that would weaken TLS. Remove it or use sslmode=verify-full.",
      );
    }
  }

  let ssl: pg.PoolConfig["ssl"] = false;
  if (!local) {
    // Other providers are verified against the system certificate authorities.
    ssl = /\.supabase\.(com|co)\.?$/.test(host)
      ? { rejectUnauthorized: true, ca: readFileSync(fileURLToPath(supabaseCa), "utf8") }
      : { rejectUnauthorized: true };
  }

  return {
    host,
    port: url.port ? Number(url.port) : 5432,
    user,
    password,
    database: database || undefined,
    ssl,
    max: 10,
    connectionTimeoutMillis: 10_000,
  };
}

export function createPool(connectionString: string): Db {
  const pool = new pg.Pool(poolConfig(connectionString));
  // Without a listener, an error on an idle connection would end the process.
  pool.on("error", (error) => console.error("Database connection error:", describeError(error)));
  return pool;
}

export async function transaction<T>(db: Db, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  // Set when the client is broken or may still be inside a transaction, so it must not be reused.
  let discard = false;
  // Stays on for the whole checkout: one lost connection can report more than one error.
  const onError = (error: Error) => {
    discard = true;
    console.error("Database connection error:", describeError(error));
  };
  // The pool drops its own listener at checkout. The callback form of connect() lets ours
  // replace it in the same turn; after `await db.connect()` an error could arrive first.
  const client = await new Promise<pg.PoolClient>((resolve, reject) => {
    db.connect((error, client) => {
      if (!client) return reject(error);
      client.on("error", onError);
      resolve(client);
    });
  });
  try {
    await client.query("BEGIN");
    const result = await work(client);
    // PostgreSQL answers the COMMIT of an aborted transaction with ROLLBACK, not an error.
    const { command } = await client.query("COMMIT");
    if (command !== "COMMIT") throw new Error("Transaction was rolled back instead of committed");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      discard = true;
    });
    throw error;
  } finally {
    client.removeListener("error", onError);
    client.release(discard);
  }
}
