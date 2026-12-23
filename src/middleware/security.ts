import type { ErrorRequestHandler, RequestHandler } from "express";
import { ipKeyGenerator, rateLimit, type AugmentedRequest, type Options } from "express-rate-limit";
import { z } from "zod";
import { AppError, describeError } from "../errors.js";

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

/**
 * Held in memory: each process counts separately and a restart clears it. `req.ip` follows
 * the `trust proxy` setting, so forwarding headers count only behind a configured proxy.
 */
const build = (options: Limit, more: Partial<Options> = {}) =>
  rateLimit({
    ...options,
    ...more,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
      const reset = (req as AugmentedRequest).rateLimit?.resetTime?.getTime() ?? Date.now() + options.windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
      res.set("Retry-After", String(retryAfterSeconds));
      res.status(429).json({ error: "RATE_LIMIT_EXCEEDED", retryAfterSeconds });
    },
  });

/** Limit per client address. */
export const limiter = (options: Limit) => build(options);

/** Limit per signed-in user, or per client address without one. */
export const userLimiter = (options: Limit) =>
  build(options, { keyGenerator: (req, res) => res.locals.userId ?? ipKeyGenerator(req.ip ?? "") });

export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (res.headersSent) {
    // Express's default handler would log the whole error, so end the response here.
    console.error("Request failed:", describeError(error));
    res.destroy();
    return;
  }
  if (error instanceof AppError) {
    res.status(error.status).json({ error: error.code, ...error.details });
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
