import { Router } from "express";
import type { Db } from "../db/pool.js";
import { requireBearer } from "../middleware/auth.js";

export function mcpRouter(db: Db) {
  const router = Router();
  router.use(requireBearer(db));

  // Placeholder: the Streamable HTTP MCP transport is mounted here.
  router.use((_req, res) => {
    res.status(501).json({ error: "NOT_IMPLEMENTED" });
  });

  return router;
}
