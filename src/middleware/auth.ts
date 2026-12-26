import { parseCookie } from "cookie";
import type { Request, RequestHandler } from "express";
import type { Db } from "../db/pool.js";
import { findEvalTokenUser, findMcpTokenUser, findSessionUser } from "../services/auth.js";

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

const readBearerToken = (req: Request) => /^Bearer +(\S+) *$/i.exec(req.headers.authorization ?? "")?.[1];

/**
 * A web session, or an evaluation user's bearer token, since those users have no login. A request
 * with an Authorization header is judged on that alone, never on its cookie.
 */
export function requireSessionOrEvalToken(db: Db): RequestHandler {
  const session = requireSession(db);
  return async (req, res, next) => {
    if (req.headers.authorization === undefined) return session(req, res, next);
    const token = readBearerToken(req);
    const userId = token ? await findEvalTokenUser(db, token) : undefined;
    if (!userId) {
      res.status(401).json({ error: "UNAUTHENTICATED" });
      return;
    }
    res.locals.userId = userId;
    next();
  };
}

/** MCP routes: identity from a bearer token only; cookies are ignored. */
export function requireBearer(
  db: Db,
  findUser: (token: string) => Promise<string | undefined> = (token) => findMcpTokenUser(db, token),
): RequestHandler {
  return async (req, res, next) => {
    const token = readBearerToken(req);
    const userId = token ? await findUser(token) : undefined;
    if (!userId) {
      res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "UNAUTHENTICATED" });
      return;
    }
    res.locals.userId = userId;
    next();
  };
}
