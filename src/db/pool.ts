import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { ConfigError, describeError } from "../errors.js";

export type Db = pg.Pool;

/**
 * Public root certificate that signs Supabase database servers. Found next to the compiled code (dist/src/db, so
 * three levels up), or else under the working directory, which is where a serverless bundle keeps `certs/`.
 * The first one that exists is used; if none does, startup fails rather than connecting unverified.
 */
export function supabaseCaPath(candidates: string[] = [fileURLToPath(new URL("../../../certs/supabase-ca.crt", import.meta.url)), join(process.cwd(), "certs", "supabase-ca.crt")]) {
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new ConfigError("The Supabase CA certificate (certs/supabase-ca.crt) is not in this deployment.");
  return found;
}

/** Connections one process may hold. A serverless deployment keeps this small: every instance has its own pool. */
export interface PoolOptions {
  max?: number;
  /** Close idle connections after this long, so a quiet instance holds none. */
  idleTimeoutMillis?: number;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
// Each of these is met or exceeded by the full verification applied to remote hosts.
const VERIFIED_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);

/**
 * Turns DATABASE_URL into explicit settings. The string itself is never given to
 * `pg`, because its query parameters override the `ssl` setting and even the host.
 * Remote hosts always use verified TLS; loopback hosts use none. Error messages
 * never quote the input, which contains the password.
 */
export function poolConfig(connectionString: string, { max = 10, idleTimeoutMillis }: PoolOptions = {}): pg.PoolConfig {
  if (!Number.isInteger(max) || max < 1 || max > 100) throw new ConfigError("The database pool size must be an integer from 1 to 100.");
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
      ? { rejectUnauthorized: true, ca: readFileSync(supabaseCaPath(), "utf8") }
      : { rejectUnauthorized: true };
  }

  return {
    host,
    port: url.port ? Number(url.port) : 5432,
    user,
    password,
    database: database || undefined,
    ssl,
    max,
    connectionTimeoutMillis: 10_000,
    ...(idleTimeoutMillis === undefined ? {} : { idleTimeoutMillis }),
  };
}

export function createPool(connectionString: string, options?: PoolOptions): Db {
  const pool = new pg.Pool(poolConfig(connectionString, options));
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
