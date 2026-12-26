import { createHash, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import type pg from "pg";
import { transaction, type Db } from "../db/pool.js";

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const EVAL_TOKEN_TTL_DAYS = 7;
export const MAX_ACTIVE_MCP_TOKENS = 10;

// Argon2id (the library default) with the OWASP minimum parameters.
const ARGON2 = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

// Verified when an email is unknown, so both login failures take similar time.
const dummyHash = hash(randomBytes(32), ARGON2);

type Queryable = Pick<pg.Pool, "query">;

const newToken = (prefix: string) => prefix + randomBytes(32).toString("base64url");
// Tokens carry 256 random bits, so a fast unsalted hash is enough.
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createSession(db: Queryable, userId: string): Promise<string> {
  const token = newToken("tg_ses_");
  await db.query("DELETE FROM sessions WHERE user_id = $1 AND expires_at <= now()", [userId]);
  await db.query("INSERT INTO sessions (user_id, hashed_session_token, expires_at) VALUES ($1, $2, $3)", [
    userId,
    hashToken(token),
    new Date(Date.now() + SESSION_TTL_MS),
  ]);
  return token;
}

export async function findSessionUser(db: Queryable, token: string): Promise<string | undefined> {
  const { rows } = await db.query<{ user_id: string }>(
    "SELECT user_id FROM sessions WHERE hashed_session_token = $1 AND expires_at > now()",
    [hashToken(token)],
  );
  return rows[0]?.user_id;
}

export async function deleteSession(db: Queryable, token: string): Promise<void> {
  await db.query("DELETE FROM sessions WHERE hashed_session_token = $1", [hashToken(token)]);
}

/** Returns a session token, or undefined if the email is already registered. */
export async function signup(db: Db, email: string, password: string): Promise<string | undefined> {
  const passwordHash = await hash(password, ARGON2);
  return transaction(db, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING id",
      [email, passwordHash],
    );
    const user = rows[0];
    if (!user) return undefined;
    await client.query("INSERT INTO profiles (user_id) VALUES ($1)", [user.id]);
    return createSession(client, user.id);
  });
}

/** Returns a session token, or undefined for an unknown email or wrong password. */
export async function login(db: Db, email: string, password: string): Promise<string | undefined> {
  const { rows } = await db.query<{ id: string; password_hash: string }>(
    "SELECT id, password_hash FROM users WHERE email = $1 AND source = 'web'",
    [email],
  );
  const user = rows[0];
  const valid = await verify(user?.password_hash ?? (await dummyHash), password);
  return user && valid ? createSession(db, user.id) : undefined;
}

export async function getAccount(db: Queryable, userId: string) {
  const { rows } = await db.query<{ email: string; created_at: Date }>(
    "SELECT email, created_at FROM users WHERE id = $1",
    [userId],
  );
  return rows[0] && { email: rows[0].email, createdAt: rows[0].created_at };
}

async function insertMcpToken(db: Queryable, userId: string, days: number) {
  const token = newToken("tg_mcp_");
  const { rows } = await db.query<{ id: string; expires_at: Date }>(
    "INSERT INTO mcp_tokens (user_id, hashed_token, expires_at) VALUES ($1, $2, now() + make_interval(days => $3)) RETURNING id, expires_at",
    [userId, hashToken(token), days],
  );
  return { id: rows[0]!.id, token, expiresAt: rows[0]!.expires_at };
}

/** Returns undefined when the user already holds the maximum number of active tokens. */
export async function createMcpToken(db: Db, userId: string, days: number) {
  return transaction(db, async (client) => {
    // The row lock stops concurrent requests from exceeding the limit.
    await client.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
    const { rows } = await client.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM mcp_tokens WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()",
      [userId],
    );
    if (rows[0]!.count >= MAX_ACTIVE_MCP_TOKENS) return undefined;
    return insertMcpToken(client, userId, days);
  });
}

/** Active tokens sort first, so the row limit can never hide one that still needs revoking. */
export async function listMcpTokens(db: Queryable, userId: string) {
  const { rows } = await db.query(
    `SELECT id, created_at AS "createdAt", expires_at AS "expiresAt", revoked_at AS "revokedAt"
       FROM mcp_tokens WHERE user_id = $1
      ORDER BY (revoked_at IS NULL AND expires_at > now()) DESC, created_at DESC LIMIT 100`,
    [userId],
  );
  return rows;
}

/** False if the token does not exist or belongs to someone else. */
export async function revokeMcpToken(db: Queryable, userId: string, tokenId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "UPDATE mcp_tokens SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 AND user_id = $2",
    [tokenId, userId],
  );
  return rowCount === 1;
}

export async function findMcpTokenUser(db: Queryable, token: string): Promise<string | undefined> {
  const { rows } = await db.query<{ user_id: string }>(
    "SELECT user_id FROM mcp_tokens WHERE hashed_token = $1 AND revoked_at IS NULL AND expires_at > now()",
    [hashToken(token)],
  );
  return rows[0]?.user_id;
}

/** The evaluation user an active token belongs to. Undefined for a web user's token. */
export async function findEvalTokenUser(db: Queryable, token: string): Promise<string | undefined> {
  const { rows } = await db.query<{ user_id: string }>(
    `SELECT t.user_id FROM mcp_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.hashed_token = $1 AND t.revoked_at IS NULL AND t.expires_at > now() AND u.source = 'eval'`,
    [hashToken(token)],
  );
  return rows[0]?.user_id;
}

export async function createEvalUser(
  db: Db,
  profile: { diet: string; allergens: string[]; city: string; budgetPaise: number | null },
): Promise<string> {
  return transaction(db, async (client) => {
    const { rows } = await client.query<{ id: string }>("INSERT INTO users (source) VALUES ('eval') RETURNING id");
    const userId = rows[0]!.id;
    await client.query(
      "INSERT INTO profiles (user_id, diet, allergens, city, default_budget_paise) VALUES ($1, $2, $3, $4, $5)",
      [userId, profile.diet, profile.allergens, profile.city, profile.budgetPaise],
    );
    return (await insertMcpToken(client, userId, EVAL_TOKEN_TTL_DAYS)).token;
  });
}
