import { fileURLToPath } from "node:url";
import express from "express";
import type { Db } from "./db/pool.js";
import { withSharedCounters } from "./middleware/rate-store.js";
import { errorHandler, type HostPolicy } from "./middleware/security.js";
import { apiRouter, DEFAULT_LIMITS, type RateLimits } from "./routes/api.js";
import type { AgentOptions } from "./routes/chat.js";
import { mcpRouter } from "./routes/mcp.js";
import { commerce, type CommerceSettings } from "./services/policy.js";

// Resolved from the compiled location (dist/src), so the working directory does not matter.
const publicDir = fileURLToPath(new URL("../../public", import.meta.url));

export interface AppOptions extends HostPolicy {
  db: Db;
  limits?: Partial<RateLimits>;
  /** Number of reverse proxies in front of the app, so limits see the real client address. */
  trustProxy?: number;
  /** Delivery and order simulation settings; tests also supply a clock. */
  settings?: Partial<CommerceSettings>;
  /** The chat assistant. Without it the chat routes answer 503. */
  agent?: AgentOptions;
  /**
   * Count rate limits in the database instead of in this process, for deployments where several instances serve
   * the same users (needs migration 009). Off by default: one process, memory counters.
   */
  sharedRateLimits?: boolean;
}

export function createApp({
  db,
  limits,
  trustProxy = 0,
  settings,
  agent,
  sharedRateLimits = false,
  allowedHosts,
  allowedOrigins,
  production = process.env.NODE_ENV === "production",
}: AppOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy);

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  const shop = commerce(db, settings);
  const closers: (() => Promise<void>)[] = [];
  /** Releases what the application holds. Call when it stops serving. */
  app.locals.close = async () => {
    await Promise.all(closers.map((close) => close()));
  };
  const counted = sharedRateLimits ? withSharedCounters({ ...DEFAULT_LIMITS, ...limits }, db) : limits;
  app.use("/api", apiRouter(shop, counted, agent, (close) => closers.push(close)));
  app.use("/mcp", mcpRouter(shop, { ...DEFAULT_LIMITS, ...counted }, { allowedHosts, allowedOrigins, production }));
  app.use(express.static(publicDir));
  app.use(errorHandler);

  return app;
}
