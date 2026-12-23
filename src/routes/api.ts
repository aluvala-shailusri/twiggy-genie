import express, { Router, type CookieOptions, type Response } from "express";
import type { Db } from "../db/pool.js";
import { readSessionToken, requireSession, SESSION_COOKIE } from "../middleware/auth.js";
import { limiter, sameOrigin, userLimiter, type Limit } from "../middleware/security.js";
import * as auth from "../services/auth.js";
import type { Commerce } from "../services/policy.js";
import { getProfile, updateProfile } from "../services/profile.js";
import * as schema from "../validation.js";
import { commerceRoutes } from "./commerce.js";

export interface RateLimits {
  login: Limit;
  signup: Limit;
  evalToken: Limit;
  commerce: Limit;
}

export const DEFAULT_LIMITS: RateLimits = {
  // Only failed logins count.
  login: { windowMs: 15 * 60_000, limit: 10, skipSuccessfulRequests: true },
  signup: { windowMs: 15 * 60_000, limit: 20 },
  // Room for an automated grader that creates one user per intent.
  evalToken: { windowMs: 60_000, limit: 120 },
  // One quota per user across all catalog, cart and order routes.
  commerce: { windowMs: 60_000, limit: 300 },
};

export function apiRouter(shop: Commerce, overrides: Partial<RateLimits> = {}) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const db: Db = shop.db;
  const router = Router();
  const session = requireSession(db);
  const cookie: CookieOptions = {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
  };

  /** Sets the new session cookie and ends any session the browser already had. */
  async function startSession(res: Response, token: string, email: string, status: number) {
    const previous = readSessionToken(res.req);
    if (previous) await auth.deleteSession(db, previous);
    res.cookie(SESSION_COOKIE, token, { ...cookie, maxAge: auth.SESSION_TTL_MS });
    res.status(status).json({ user: { email } });
  }

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(express.json({ limit: "16kb" }));

  // No cookie or shared secret is involved, so this sits ahead of the origin check.
  router.post("/eval/token", limiter(limits.evalToken), async (req, res) => {
    const { budget, ...profile } = schema.evalTokenSchema.parse(req.body);
    const budgetPaise = budget == null ? null : schema.toPaise(budget);
    res.json({ token: await auth.createEvalUser(db, { ...profile, budgetPaise }) });
  });

  router.use(sameOrigin);

  router.post("/auth/signup", limiter(limits.signup), async (req, res) => {
    const { email, password } = schema.signupSchema.parse(req.body);
    const token = await auth.signup(db, email, password);
    if (!token) {
      res.status(409).json({ error: "EMAIL_TAKEN" });
      return;
    }
    await startSession(res, token, email, 201);
  });

  router.post("/auth/login", limiter(limits.login), async (req, res) => {
    const { email, password } = schema.loginSchema.parse(req.body);
    const token = await auth.login(db, email, password);
    if (!token) {
      res.status(401).json({ error: "INVALID_CREDENTIALS" });
      return;
    }
    await startSession(res, token, email, 200);
  });

  router.post("/auth/logout", async (req, res) => {
    const token = readSessionToken(req);
    if (token) await auth.deleteSession(db, token);
    res.clearCookie(SESSION_COOKIE, cookie).status(204).end();
  });

  router.get("/auth/me", session, async (_req, res) => {
    res.json({ user: await auth.getAccount(db, res.locals.userId) });
  });

  router.get("/profile", session, async (_req, res) => {
    res.json({ profile: await getProfile(db, res.locals.userId) });
  });

  router.patch("/profile", session, async (req, res) => {
    const patch = schema.profilePatchSchema.parse(req.body);
    res.json({ profile: await updateProfile(db, res.locals.userId, patch) });
  });

  router.post("/mcp-tokens", session, async (req, res) => {
    const { expiresInDays } = schema.mcpTokenSchema.parse(req.body ?? {});
    const created = await auth.createMcpToken(db, res.locals.userId, expiresInDays);
    if (!created) {
      res.status(409).json({ error: "TOKEN_LIMIT_REACHED" });
      return;
    }
    res.status(201).json(created);
  });

  router.get("/mcp-tokens", session, async (_req, res) => {
    res.json({ tokens: await auth.listMcpTokens(db, res.locals.userId) });
  });

  router.delete("/mcp-tokens/:id", session, async (req, res) => {
    const id = schema.idSchema.safeParse(req.params.id);
    if (!id.success || !(await auth.revokeMcpToken(db, res.locals.userId, id.data))) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }
    res.status(204).end();
  });

  commerceRoutes(router, shop, session, userLimiter(limits.commerce));

  router.use((_req, res) => {
    res.status(404).json({ error: "NOT_FOUND" });
  });

  return router;
}
