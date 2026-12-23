import { fileURLToPath } from "node:url";
import express from "express";
import type { Db } from "./db/pool.js";
import { errorHandler } from "./middleware/security.js";
import { apiRouter, type RateLimits } from "./routes/api.js";
import { mcpRouter } from "./routes/mcp.js";
import { commerce, type CommerceSettings } from "./services/policy.js";

// Resolved from the compiled location (dist/src), so the working directory does not matter.
const publicDir = fileURLToPath(new URL("../../public", import.meta.url));

export interface AppOptions {
  db: Db;
  limits?: Partial<RateLimits>;
  /** Number of reverse proxies in front of the app, so limits see the real client address. */
  trustProxy?: number;
  /** Delivery and order simulation settings; tests also supply a clock. */
  settings?: Partial<CommerceSettings>;
}

export function createApp({ db, limits, trustProxy = 0, settings }: AppOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy);

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.use("/api", apiRouter(commerce(db, settings), limits));
  app.use("/mcp", mcpRouter(db));
  app.use(express.static(publicDir));
  app.use(errorHandler);

  return app;
}
