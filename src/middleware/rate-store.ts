import type { ClientRateLimitInfo, Store } from "express-rate-limit";
import type { Db } from "../db/pool.js";

/** One in this many increments also removes counters that ended long ago. No background worker is needed. */
const SWEEP_ONE_IN = 200;
const SWEEP_AFTER = "1 day";

/**
 * Rate-limit counters in PostgreSQL, shared by every process that uses the same database. Each limiter has its own
 * `bucket`, so limits never count one another. A hit is one atomic statement: it starts a new window when the old
 * one has ended, and otherwise adds to it, so concurrent requests cannot be missed or double counted.
 */
export class PostgresStore implements Store {
  readonly localKeys = false;
  readonly prefix: string;

  constructor(
    private readonly db: Db,
    private readonly bucket: string,
    private readonly windowMs: number,
  ) {
    this.prefix = `${bucket}:`;
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const { rows } = await this.db.query<{ hits: number; reset_at: Date }>(
      `INSERT INTO rate_limits AS r (bucket, key, hits, reset_at)
       VALUES ($1, $2, 1, now() + $3 * interval '1 millisecond')
       ON CONFLICT (bucket, key) DO UPDATE SET
         hits = CASE WHEN r.reset_at <= now() THEN 1 ELSE r.hits + 1 END,
         reset_at = CASE WHEN r.reset_at <= now() THEN now() + $3 * interval '1 millisecond' ELSE r.reset_at END
       RETURNING hits, reset_at`,
      [this.bucket, key, this.windowMs],
    );
    if (Math.random() * SWEEP_ONE_IN < 1) {
      // Housekeeping only: a failure here never affects the request.
      this.db.query(`DELETE FROM rate_limits WHERE reset_at < now() - interval '${SWEEP_AFTER}'`).catch(() => {});
    }
    return { totalHits: rows[0]!.hits, resetTime: rows[0]!.reset_at };
  }

  /** Takes back one hit, for limits that count only failures or only successes. */
  async decrement(key: string): Promise<void> {
    await this.db.query("UPDATE rate_limits SET hits = greatest(hits - 1, 0) WHERE bucket = $1 AND key = $2 AND reset_at > now()", [this.bucket, key]);
  }

  async resetKey(key: string): Promise<void> {
    await this.db.query("DELETE FROM rate_limits WHERE bucket = $1 AND key = $2", [this.bucket, key]);
  }

  async resetAll(): Promise<void> {
    await this.db.query("DELETE FROM rate_limits WHERE bucket = $1", [this.bucket]);
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    const { rows } = await this.db.query<{ hits: number; reset_at: Date }>(
      "SELECT hits, reset_at FROM rate_limits WHERE bucket = $1 AND key = $2 AND reset_at > now()",
      [this.bucket, key],
    );
    return rows[0] && { totalHits: rows[0].hits, resetTime: rows[0].reset_at };
  }
}

/** Gives every limit its own shared counter, named for the limit, so all instances agree on the names. */
export function withSharedCounters<T extends { [K in keyof T]: { windowMs: number } }>(limits: T, db: Db): { [K in keyof T]: T[K] & { store: Store } } {
  return Object.fromEntries(
    Object.entries<{ windowMs: number }>(limits).map(([name, limit]) => [name, { ...limit, store: new PostgresStore(db, name, limit.windowMs) }]),
  ) as never;
}
