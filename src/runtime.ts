/**
 * Builds the application from environment settings: the one place that reads them, shared by the long-running
 * server (src/server.ts) and the serverless function (src/vercel.ts). It validates everything before anything
 * starts, and its messages never quote a secret.
 */
import { geminiProvider } from "./agent/provider.js";
import { createApp } from "./app.js";
import { createPool, type Db } from "./db/pool.js";
import { ConfigError } from "./errors.js";
import { checkHostPolicy, checkHostResolution, list } from "./middleware/security.js";
import { DEFAULT_SETTINGS } from "./services/policy.js";

export interface RuntimeOptions {
  env?: NodeJS.ProcessEnv;
  /** A function instance that serves requests for a while and may sit beside many others. */
  serverless?: boolean;
}

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number) {
  const value = Number(env[name] || fallback);
  if (!(value > 0 && Number.isFinite(value))) throw new ConfigError(`${name} must be a positive number.`);
  return value;
}

/** Room a turn needs beyond its model calls: the shop's own work, and the reply. */
const DURATION_MARGIN_MS = 10_000;

export async function createRuntime({ env = process.env, serverless = false }: RuntimeOptions = {}) {
  const url = env.DATABASE_URL;
  if (!url) throw new ConfigError("DATABASE_URL is not set.");

  const trustProxy = Number(env.TRUST_PROXY ?? 0);
  if (!Number.isSafeInteger(trustProxy) || trustProxy < 0) throw new ConfigError("TRUST_PROXY must be a non-negative integer.");
  const settings = {
    speedKmh: positive(env, "DELIVERY_SPEED_KMH", DEFAULT_SETTINGS.speedKmh),
    simulationSpeed: positive(env, "ORDER_SIMULATION_SPEED", DEFAULT_SETTINGS.simulationSpeed),
  };
  const hosts = { allowedHosts: list(env.ALLOWED_HOSTS), allowedOrigins: list(env.ALLOWED_ORIGINS), production: env.NODE_ENV === "production" };
  checkHostPolicy(hosts);
  await checkHostResolution(hosts);

  const { GEMINI_API_KEY: apiKey, GEMINI_MODEL: model } = env;
  const timeoutMs = positive(env, "GEMINI_TIMEOUT_MS", 60_000);
  if (timeoutMs > 300_000) throw new ConfigError("GEMINI_TIMEOUT_MS must be at most 300000.");
  // A turn makes several model calls, so it gets three times the bound of one.
  const turnMs = timeoutMs * 3;
  if (serverless) {
    // A function that is stopped mid-turn leaves the turn to be recovered. Better to refuse a setting that
    // would make that routine than to find out in production.
    const seconds = positive(env, "FUNCTION_MAX_DURATION_SECONDS", 300);
    if (apiKey && model && turnMs + DURATION_MARGIN_MS > seconds * 1000) {
      throw new ConfigError(
        `GEMINI_TIMEOUT_MS is too large for a function that may run ${seconds} s: three model calls (${turnMs} ms) plus ${DURATION_MARGIN_MS} ms must fit. Lower it, or raise maxDuration in vercel.json and FUNCTION_MAX_DURATION_SECONDS.`,
      );
    }
  }
  const agent = apiKey && model ? { provider: geminiProvider({ apiKey, model, timeoutMs }), turnLimits: { turnMs } } : undefined;
  if (!agent) console.log("Chat assistant is off: set GEMINI_API_KEY and GEMINI_MODEL.");
  // Durations and sizes only; off unless asked for.
  if (agent && env.AGENT_TIMING === "1") {
    Object.assign(agent, { onTiming: (timing: object) => console.log(`agent-timing ${JSON.stringify(timing)}`) });
  }

  const store = env.RATE_LIMIT_STORE ?? (serverless ? "postgres" : "memory");
  if (store !== "memory" && store !== "postgres") throw new ConfigError("RATE_LIMIT_STORE must be memory or postgres.");
  // Every function instance has its own pool, so a serverless deployment keeps each one small.
  const poolMax = env.DB_POOL_MAX ? Number(env.DB_POOL_MAX) : serverless ? 3 : 10;
  const db: Db = createPool(url, { max: poolMax, ...(serverless ? { idleTimeoutMillis: 10_000 } : {}) });
  try {
    if (store === "postgres") await requireRateLimitTable(db);
    const app = createApp({ db, trustProxy, settings, agent, sharedRateLimits: store === "postgres", ...hosts });
    return { app, db, close: async () => { await app.locals.close().catch(() => {}); await db.end().catch(() => {}); } };
  } catch (error) {
    await db.end().catch(() => {});
    throw error;
  }
}

/** Shared counters need migration 009. Without it every request would fail, so say so once, plainly. */
async function requireRateLimitTable(db: Db) {
  const { rows } = await db.query<{ present: string | null }>("SELECT to_regclass('public.rate_limits')::text AS present");
  if (!rows[0]?.present) {
    throw new ConfigError("Shared rate limits need migration 009_rate_limits.sql. Run `npm run migrate`, or set RATE_LIMIT_STORE=memory.");
  }
}
