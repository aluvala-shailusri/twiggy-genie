import { fileURLToPath } from "node:url";
import express from "express";
import type { Db } from "./db/pool.js";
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
}

export function createApp({
  db,
  limits,
  trustProxy = 0,
  settings,
  agent,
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
  app.use("/api", apiRouter(shop, limits, agent, (close) => closers.push(close)));
  app.use("/mcp", mcpRouter(shop, { ...DEFAULT_LIMITS, ...limits }, { allowedHosts, allowedOrigins, production }));
  app.use(express.static(publicDir));
  app.use(errorHandler);

  return app;
}
