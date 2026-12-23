import { createApp } from "./app.js";
import { createPool } from "./db/pool.js";
import { ConfigError, describeError } from "./errors.js";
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
  createApp({ db: createPool(url), trustProxy, settings }).listen(port, (error) => {
    if (error) fail(error);
    console.log(`Twiggy Genie listening on port ${port}`);
  });
} catch (error) {
  fail(error);
}
