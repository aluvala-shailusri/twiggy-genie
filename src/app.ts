import { fileURLToPath } from "node:url";
import express from "express";
import { apiRouter } from "./routes/api.js";
import { mcpRouter } from "./routes/mcp.js";

// Resolved from the compiled location (dist/src), so the working directory does not matter.
const publicDir = fileURLToPath(new URL("../../public", import.meta.url));

export function createApp() {
  const app = express();
  app.disable("x-powered-by");

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.use("/api", apiRouter);
  app.use("/mcp", mcpRouter);
  app.use(express.static(publicDir));

  return app;
}
