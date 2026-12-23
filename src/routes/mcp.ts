import { Router } from "express";

export const mcpRouter = Router();

// Placeholder: the authenticated Streamable HTTP MCP transport is mounted here.
mcpRouter.use((_req, res) => {
  res.status(501).json({ error: "NOT_IMPLEMENTED" });
});
