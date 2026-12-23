import { fileURLToPath } from "node:url";
import express from "express";
import type { Db } from "./db/pool.js";
import { errorHandler } from "./middleware/security.js";
import { apiRouter, type RateLimits } from "./routes/api.js";
import { mcpRouter } from "./routes/mcp.js";

// Resolved from the compiled location (dist/src), so the working directory does not matter.
const publicDir = fileURLToPath(new URL("../../public", import.meta.url));

export interface AppOptions {
  db: Db;
  limits?: RateLimits;
  /** Number of reverse proxies in front of the app, so limits see the real client address. */
  trustProxy?: number;
}

export function createApp({ db, limits, trustProxy = 0 }: AppOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy);

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.use("/api", apiRouter(db, limits));
  app.use("/mcp", mcpRouter(db));
  app.use(express.static(publicDir));
  app.use(errorHandler);

  return app;
}
