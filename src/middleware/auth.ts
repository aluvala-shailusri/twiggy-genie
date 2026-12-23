import { parseCookie } from "cookie";
import type { Request, RequestHandler } from "express";
import type { Db } from "../db/pool.js";
import { findMcpTokenUser, findSessionUser } from "../services/auth.js";

export const SESSION_COOKIE = "tg_session";

export const readSessionToken = (req: Request) => parseCookie(req.headers.cookie ?? "")[SESSION_COOKIE];

/** Web routes: identity from the session cookie, stored in res.locals.userId. */
export function requireSession(db: Db): RequestHandler {
  return async (req, res, next) => {
    const token = readSessionToken(req);
    const userId = token ? await findSessionUser(db, token) : undefined;
    if (!userId) {
      res.status(401).json({ error: "UNAUTHENTICATED" });
      return;
    }
    res.locals.userId = userId;
    next();
  };
}

/** MCP routes: identity from a bearer token only; cookies are ignored. */
export function requireBearer(db: Db): RequestHandler {
  return async (req, res, next) => {
    const token = /^Bearer +(\S+) *$/i.exec(req.headers.authorization ?? "")?.[1];
    const userId = token ? await findMcpTokenUser(db, token) : undefined;
    if (!userId) {
      res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "UNAUTHENTICATED" });
      return;
    }
    res.locals.userId = userId;
    next();
  };
}
