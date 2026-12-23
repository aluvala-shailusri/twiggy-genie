import type { ErrorRequestHandler, RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { describeError } from "../errors.js";

/** Rejects cross-site writes. Browsers send Origin on them; other clients usually send none. */
export const sameOrigin: RequestHandler = (req, res, next) => {
  const origin = req.headers.origin;
  if (req.method !== "GET" && req.method !== "HEAD" && origin !== undefined) {
    if (!URL.canParse(origin) || new URL(origin).host !== req.host) {
      res.status(403).json({ error: "CROSS_ORIGIN_REQUEST" });
      return;
    }
  }
  next();
};

export interface Limit {
  windowMs: number;
  limit: number;
  skipSuccessfulRequests?: boolean;
}

/** Per-client-address limit, held in memory (single process). */
export const limiter = (options: Limit) =>
  rateLimit({ ...options, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "RATE_LIMITED" } });

export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (res.headersSent) {
    // Express's default handler would log the whole error, so end the response here.
    console.error("Request failed:", describeError(error));
    res.destroy();
    return;
  }
  if (error instanceof z.ZodError) {
    const details = error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message }));
    res.status(400).json({ error: "INVALID_INPUT", details });
    return;
  }
  // Body parser errors. Their messages can quote the body, so they are not logged.
  const status = (error as { status?: number }).status;
  if (status && status >= 400 && status < 500) {
    res.status(status).json({ error: "INVALID_REQUEST" });
    return;
  }
  console.error("Request failed:", describeError(error));
  res.status(500).json({ error: "INTERNAL_ERROR" });
};
