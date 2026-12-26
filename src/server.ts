import { geminiProvider } from "./agent/provider.js";
import { createApp } from "./app.js";
import { createPool } from "./db/pool.js";
import { ConfigError, describeError } from "./errors.js";
import { checkHostPolicy, checkHostResolution, list } from "./middleware/security.js";
import { DEFAULT_SETTINGS } from "./services/policy.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);
const trustProxy = Number(process.env.TRUST_PROXY ?? 0);

function fail(error: unknown): never {
  console.error("Startup failed:", describeError(error));
  process.exit(1);
}

function positive(name: string, fallback: number) {
  const value = Number(process.env[name] || fallback);
  if (!(value > 0 && Number.isFinite(value))) throw new ConfigError(`${name} must be a positive number.`);
  return value;
}

// Node's default crash report would print the raw message and stack.
process.on("uncaughtException", fail);

try {
  if (!Number.isSafeInteger(trustProxy) || trustProxy < 0) {
    throw new ConfigError("TRUST_PROXY must be a non-negative integer.");
  }
  const settings = {
    speedKmh: positive("DELIVERY_SPEED_KMH", DEFAULT_SETTINGS.speedKmh),
    simulationSpeed: positive("ORDER_SIMULATION_SPEED", DEFAULT_SETTINGS.simulationSpeed),
  };
  const hosts = {
    allowedHosts: list(process.env.ALLOWED_HOSTS),
    allowedOrigins: list(process.env.ALLOWED_ORIGINS),
    production: process.env.NODE_ENV === "production",
  };
  checkHostPolicy(hosts);
  await checkHostResolution(hosts);
  const { GEMINI_API_KEY: apiKey, GEMINI_MODEL: model } = process.env;
  const timeoutMs = positive("GEMINI_TIMEOUT_MS", 60_000);
  if (timeoutMs > 300_000) throw new ConfigError("GEMINI_TIMEOUT_MS must be at most 300000.");
  // A turn makes several model calls, so it gets three times the bound of one.
  const agent = apiKey && model
    ? { provider: geminiProvider({ apiKey, model, timeoutMs }), turnLimits: { turnMs: timeoutMs * 3 } }
    : undefined;
  if (!agent) console.log("Chat assistant is off: set GEMINI_API_KEY and GEMINI_MODEL.");
  const db = createPool(url);
  // Durations and sizes only; off unless asked for.
  if (agent && process.env.AGENT_TIMING === "1") {
    Object.assign(agent, { onTiming: (timing: object) => console.log(`agent-timing ${JSON.stringify(timing)}`) });
  }
  const app = createApp({ db, trustProxy, settings, agent, ...hosts });
  const server = app.listen(port, (error) => {
    if (error) fail(error);
    console.log(`Twiggy Genie listening on port ${port}`);
  });
  for (const name of ["SIGINT", "SIGTERM"] as const) {
    process.once(name, async () => {
      server.close();
      server.closeAllConnections();
      await app.locals.close().catch(() => {});
      await db.end().catch(() => {});
      process.exit(0);
    });
  }
} catch (error) {
  fail(error);
}
