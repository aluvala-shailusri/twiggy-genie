/** Server-owned conversation and approval state. Every read and write is scoped to its user. */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { transaction, type Db } from "../db/pool.js";
import { AppError } from "../errors.js";
import { cartSnapshot } from "../services/cart.js";
import type { Commerce } from "../services/policy.js";
import type { MarkedPart } from "./proposals.js";
import type { Content } from "./provider.js";
import type { StatedRestrictions } from "./restrictions.js";

const MAX_CONVERSATIONS = 20;
const MAX_TURNS = 10;
const MAX_HISTORY_CHARS = 60_000;
const MAX_KNOWN_IDS = 1000;

export interface Conversation {
  id: string;
  /** Each turn keeps its function calls and responses together. */
  turns: Content[][];
  knownIds: string[];
  /** The conversation's budget. Food safety requirements are the user's, in services/safety.ts. */
  restrictions: StatedRestrictions;
}

export type ApprovalState =
  | "PENDING"
  | "AWAITING_SECOND"
  | "PLACING"
  | "UNCERTAIN"
  | "PLACED"
  | "REJECTED"
  | "SUPERSEDED"
  | "EXPIRED"
  | "FAILED";

export interface Approval {
  id: string;
  conversation_id: string;
  confirmation_id: string;
  preview: Record<string, unknown>;
  requires_second: boolean;
  state: ApprovalState;
  challenge: string;
  expires_at: Date;
  order_id: string | null;
  failure: string | null;
  stale: boolean;
}

// `stale`: a placement that has not reported back for this long was interrupted.
const APPROVAL_COLUMNS = `id, conversation_id, confirmation_id, preview, requires_second, state, challenge,
  expires_at, order_id, failure, updated_at < now() - interval '60 seconds' AS stale`;

export async function createConversation(db: Db, userId: string) {
  return transaction(db, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO agent_conversations (user_id) VALUES ($1) RETURNING id",
      [userId],
    );
    // Old conversations go, but never one whose order outcome is still open.
    await client.query(
      `DELETE FROM agent_conversations c WHERE c.id IN (
         SELECT id FROM agent_conversations WHERE user_id = $1 ORDER BY updated_at DESC, id OFFSET $2
       ) AND (c.turn_token IS NULL OR c.turn_expires_at <= now())
       AND NOT EXISTS (
         SELECT 1 FROM agent_approvals a WHERE a.conversation_id = c.id
            AND (a.state IN ('PLACING', 'UNCERTAIN') OR (a.state IN ('PENDING', 'AWAITING_SECOND') AND a.expires_at > now()))
       ) AND NOT EXISTS (
         SELECT 1 FROM agent_cancellations x WHERE x.conversation_id = c.id AND x.state IN ('PENDING', 'EXECUTING', 'UNCERTAIN')
       ) AND NOT EXISTS (
         SELECT 1 FROM agent_cart_ops o WHERE o.conversation_id = c.id AND o.state IN ('DISPATCHED', 'UNKNOWN')
       )`,
      [userId, MAX_CONVERSATIONS],
    );
    return rows[0]!.id;
  });
}

export async function readConversation(db: Db, userId: string, id: string): Promise<Conversation> {
  const { rows } = await db.query<Conversation>(
    `SELECT id, turns, known_ids AS "knownIds", restrictions FROM agent_conversations WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  if (!rows[0]) throw new AppError(404, "NOT_FOUND");
  return rows[0];
}

const PREVIEW_CHARS = 80;
export const MAX_LIST_LIMIT = 20;
const CURSOR_SHAPE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export interface ConversationSummary {
  conversationId: string;
  preview: string;
  createdAt: Date;
  updatedAt: Date;
}

/** The latest retained message the user typed. Tool responses are also stored as user content, so they are skipped. */
function latestUserText(turns: Content[][]): string {
  for (const turn of [...turns].reverse()) {
    const text = (turn[0]?.role === "user" ? turn[0].parts ?? [] : [])
      .map((part) => (part.text && !part.thought ? part.text : ""))
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (text) return [...text].slice(0, PREVIEW_CHARS).join("");
  }
  return "";
}

/** Newest first, ties broken by ID. The cursor is opaque to clients and checked before it reaches the database. */
export async function listConversations(db: Db, userId: string, limit: number, cursor?: string) {
  let after: [string, string] | undefined;
  if (cursor !== undefined) {
    const match = CURSOR_SHAPE.exec(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!match || Buffer.from(cursor, "base64url").toString("base64url") !== cursor) {
      throw new AppError(400, "INVALID_CURSOR");
    }
    after = [match[1]!, match[2]!];
  }
  const { rows } = await db.query<{ id: string; turns: Content[][]; created_at: Date; updated_at: Date; key: string }>(
    `SELECT id, turns, created_at, updated_at,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS key
       FROM agent_conversations
      WHERE user_id = $1 AND ($2::timestamptz IS NULL OR (updated_at, id) < ($2::timestamptz, $3::uuid))
      ORDER BY updated_at DESC, id DESC
      LIMIT $4`,
    [userId, after?.[0] ?? null, after?.[1] ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    conversations: page.map<ConversationSummary>((row) => ({
      conversationId: row.id,
      preview: latestUserText(row.turns),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
    nextCursor: rows.length > limit && last ? Buffer.from(`${last.key}|${last.id}`).toString("base64url") : null,
  };
}

/** Takes the conversation's turn lease and records the message ID, so a resend does nothing. */
export async function claimTurn(db: Db, userId: string, id: string, messageId: string, leaseMs: number) {
  const token = randomUUID();
  const { rows } = await db.query<Conversation>(
    `UPDATE agent_conversations
        SET turn_token = $3, turn_expires_at = now() + $5::int * interval '1 millisecond',
            message_ids = (array_append(message_ids, $4::uuid))[greatest(1, cardinality(message_ids) - 98):]
      WHERE id = $1 AND user_id = $2 AND NOT ($4::uuid = ANY (message_ids))
        AND (turn_token IS NULL OR turn_expires_at <= now())
      RETURNING id, turns, known_ids AS "knownIds", restrictions`,
    [id, userId, token, messageId, leaseMs],
  );
  if (rows[0]) return { conversation: rows[0], token };
  const existing = await db.query<{ seen: boolean }>(
    "SELECT $3::uuid = ANY (message_ids) AS seen FROM agent_conversations WHERE id = $1 AND user_id = $2",
    [id, userId, messageId],
  );
  if (!existing.rows[0]) throw new AppError(404, "NOT_FOUND");
  throw new AppError(409, existing.rows[0].seen ? "DUPLICATE_MESSAGE" : "TURN_IN_PROGRESS");
}

/** A turn too large to keep loses its tool traffic: what was asked and what was answered remain. */
function compact(turn: Content[]): Content[] {
  if (JSON.stringify(turn).length <= MAX_HISTORY_CHARS) return turn;
  const clip = (content: Content | undefined, role: string): Content => {
    const mark = content?.parts?.map((part: MarkedPart) => part.proposal).find(Boolean);
    const text = (content?.parts?.map((part) => part.text ?? "").join("") ?? "").slice(0, 4000);
    const part: MarkedPart = { text, ...(mark ? { proposal: mark } : {}) };
    return { role, parts: [part] };
  };
  const last = turn.at(-1);
  return [clip(turn[0], "user"), clip(last?.role === "model" ? last : undefined, "model")];
}

/** Drops whole old turns, never part of one. Approvals and open cart changes live in their own tables. */
export function bounded(turns: Content[][]) {
  const kept = turns.slice(-MAX_TURNS).map(compact);
  while (kept.length > 1 && JSON.stringify(kept).length > MAX_HISTORY_CHARS) kept.shift();
  return kept;
}

/** Kept as soon as they are read, so that a turn that dies does not lose a requirement. */
export async function saveRestrictions(db: Db, conversationId: string, token: string, restrictions: StatedRestrictions) {
  await db.query("UPDATE agent_conversations SET restrictions = $3 WHERE id = $1 AND turn_token = $2", [
    conversationId,
    token,
    JSON.stringify(restrictions),
  ]);
}

/**
 * Saves the turn and releases the lease. False when the lease now belongs to someone else, in
 * which case nothing was written.
 */
export async function finishTurn(
  db: Db,
  conversation: Conversation,
  token: string,
  turn: Content[] | undefined,
  usage: { promptTokens: number; outputTokens: number },
  /** A turn that did nothing frees its message ID, so the same message can be sent again. */
  forget?: string,
) {
  const turns = bounded(turn ? [...conversation.turns, turn] : conversation.turns);
  const { rowCount } = await db.query(
    `UPDATE agent_conversations
        SET turns = $3, known_ids = $4, prompt_tokens = prompt_tokens + $5, output_tokens = output_tokens + $6,
            message_ids = CASE WHEN $7::uuid IS NULL THEN message_ids ELSE array_remove(message_ids, $7::uuid) END,
            restrictions = $8, turn_token = NULL, turn_expires_at = NULL, updated_at = now()
      WHERE id = $1 AND turn_token = $2`,
    [
      conversation.id,
      token,
      // NUL cannot be stored in jsonb, and model output could contain one.
      JSON.stringify(turns).replaceAll("\\u0000", ""),
      conversation.knownIds.slice(-MAX_KNOWN_IDS),
      usage.promptTokens,
      usage.outputTokens,
      forget ?? null,
      JSON.stringify(conversation.restrictions),
    ],
  );
  return rowCount === 1;
}

/** Frees the lease after a failed save. The message ID stays recorded, so it is not run again. */
export async function releaseTurn(db: Db, id: string, token: string) {
  await db.query(
    "UPDATE agent_conversations SET turn_token = NULL, turn_expires_at = NULL WHERE id = $1 AND turn_token = $2",
    [id, token],
  );
}

export async function holdsLease(db: Db, conversationId: string, token: string) {
  const { rows } = await db.query(
    "SELECT 1 FROM agent_conversations WHERE id = $1 AND turn_token = $2 AND turn_expires_at > now()",
    [conversationId, token],
  );
  return rows.length === 1;
}

/** Serialises approval creation for one user. */
const lockApprovals = (client: pg.PoolClient, userId: string) =>
  client.query("SELECT pg_advisory_xact_lock(724003, hashtext($1))", [userId]);

const SUPERSEDE = `UPDATE agent_approvals SET state = 'SUPERSEDED', updated_at = now()
  WHERE user_id = $1 AND state IN ('PENDING', 'AWAITING_SECOND')`;

/** A turn's claim on its conversation. Work done for a turn happens only while this holds. */
export interface Lease {
  conversationId: string;
  token: string;
}

const LEASE = `SELECT 1 FROM agent_conversations
  WHERE id = $1 AND turn_token = $2 AND turn_expires_at > clock_timestamp()`;

/** Holds off a takeover until the transaction ends. False when the lease is already gone. */
export async function lockLease(client: pg.PoolClient, { conversationId, token }: Lease) {
  const { rows } = await client.query(`${LEASE} FOR SHARE`, [conversationId, token]);
  return rows.length === 1;
}

/**
 * The shop's guard for one turn: no change once the lease is gone, or once the user has reviewed
 * the cart as it stands after a change of this turn that had not answered.
 */
export async function assertLease(client: pg.PoolClient, lease: Lease) {
  const reconciled = await client.query(
    "SELECT 1 FROM agent_cart_ops WHERE conversation_id = $1 AND turn_token = $2 AND state = 'RECONCILED'",
    [lease.conversationId, lease.token],
  );
  if (reconciled.rows.length || !(await lockLease(client, lease))) throw new AppError(409, "TURN_SUPERSEDED");
}

/** Call before anything that changes the cart or prices it again. */
export async function supersedeApprovals(db: Db, userId: string) {
  await db.query(SUPERSEDE, [userId]);
}

/** Whether an approved order is still without a known outcome. */
export async function hasUnresolvedOrder(db: Db, userId: string) {
  const { rows } = await db.query(
    "SELECT 1 FROM agent_approvals WHERE user_id = $1 AND state IN ('PLACING', 'UNCERTAIN')",
    [userId],
  );
  return rows.length > 0;
}

export async function createApproval(
  db: Db,
  userId: string,
  conversationId: string,
  input: { confirmationId: string; preview: Record<string, unknown>; requiresSecond: boolean; expiresAt: Date },
  token: string,
): Promise<Approval | undefined> {
  return transaction(db, async (client) => {
    await lockApprovals(client, userId);
    if (!(await lockLease(client, { conversationId, token }))) return undefined;
    await client.query(SUPERSEDE, [userId]);
    // The unique index refuses this while an earlier order is being placed.
    const { rows } = await client.query<Approval>(
      `INSERT INTO agent_approvals (conversation_id, user_id, confirmation_id, preview, requires_second, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${APPROVAL_COLUMNS}`,
      [conversationId, userId, input.confirmationId, JSON.stringify(input.preview), input.requiresSecond, input.expiresAt],
    );
    return rows[0]!;
  });
}

export async function readApproval(db: Db, userId: string, conversationId: string, id: string) {
  const { rows } = await db.query<Approval>(
    `SELECT ${APPROVAL_COLUMNS} FROM agent_approvals WHERE id = $1 AND conversation_id = $2 AND user_id = $3`,
    [id, conversationId, userId],
  );
  return rows[0];
}

/** The conversation's approval that still needs the user. */
export async function openApproval(db: Db, userId: string, conversationId: string, now: Date) {
  const { rows } = await db.query<Approval>(
    `SELECT ${APPROVAL_COLUMNS} FROM agent_approvals
      WHERE conversation_id = $1 AND user_id = $2
        AND (state IN ('PLACING', 'UNCERTAIN') OR (state IN ('PENDING', 'AWAITING_SECOND') AND expires_at > $3))
      ORDER BY created_at DESC LIMIT 1`,
    [conversationId, userId, now],
  );
  return rows[0];
}

export async function latestOrderId(db: Db, userId: string) {
  const { rows } = await db.query<{ order_id: string }>(
    `SELECT order_id FROM agent_approvals WHERE user_id = $1 AND state = 'PLACED'
      ORDER BY updated_at DESC LIMIT 1`,
    [userId],
  );
  return rows[0]?.order_id;
}

/**
 * Moves an approval on only if it is still in `from` with the same challenge. Of any number of
 * concurrent requests, one succeeds.
 */
export async function moveApproval(
  db: Db,
  approval: Approval,
  from: ApprovalState,
  to: ApprovalState,
  options: { newChallenge?: boolean; unexpiredAt?: Date; orderId?: string; failure?: string } = {},
): Promise<Approval | undefined> {
  const { rows } = await db.query<Approval>(
    `UPDATE agent_approvals
        SET state = $4, updated_at = now(), order_id = coalesce($5, order_id), failure = $6,
            challenge = CASE WHEN $7 THEN gen_random_uuid() ELSE challenge END
      WHERE id = $1 AND state = $2 AND challenge = $3
        AND ($8::timestamptz IS NULL OR expires_at > $8)
        AND ($2 <> 'PLACING' OR $4 <> 'PLACING' OR updated_at < now() - interval '60 seconds')
      RETURNING ${APPROVAL_COLUMNS}`,
    [
      approval.id,
      from,
      approval.challenge,
      to,
      options.orderId ?? null,
      options.failure ?? null,
      options.newChallenge ?? false,
      options.unexpiredAt ?? null,
    ],
  );
  return rows[0];
}

export interface CartOp {
  id: string;
  conversation_id: string;
  args: Record<string, unknown>;
  state: "NOT_DISPATCHED" | "DISPATCHED" | "UNKNOWN" | "APPLIED" | "REJECTED" | "RECONCILED";
  stale: boolean;
}

const CART_OP_COLUMNS = `id, conversation_id, args, state, updated_at < now() - interval '60 seconds' AS stale`;

/** The user's cart change that has no known outcome, whichever conversation sent it. */
export async function unresolvedCartOp(db: Db | pg.PoolClient, userId: string) {
  const { rows } = await db.query<CartOp>(
    `SELECT ${CART_OP_COLUMNS} FROM agent_cart_ops WHERE user_id = $1 AND state IN ('DISPATCHED', 'UNKNOWN')`,
    [userId],
  );
  return rows[0];
}

/**
 * Records a change before it is sent. The change must not be sent unless an ID comes back:
 * "DUPLICATE" means this message already changed this dish, undefined that the lease is gone or
 * another change is still unresolved.
 */
export async function dispatchCartOp(
  db: Db | pg.PoolClient,
  userId: string,
  lease: Lease,
  messageId: string,
  dishId: string,
  args: Record<string, unknown>,
): Promise<{ id: string } | "DUPLICATE" | undefined> {
  try {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO agent_cart_ops (conversation_id, user_id, args, state, message_id, turn_token, dish_id)
       SELECT id, user_id, $4, 'DISPATCHED', $5, $3, $6 FROM agent_conversations
        WHERE id = $1 AND user_id = $2 AND turn_token = $3 AND turn_expires_at > now()
       RETURNING id`,
      [lease.conversationId, userId, lease.token, JSON.stringify(args), messageId, dishId],
    );
    return rows[0];
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    if (code !== "23505") throw error;
    return constraint === "agent_cart_ops_once_per_message" ? "DUPLICATE" : undefined;
  }
}

export async function settleCartOp(db: Db, id: string, state: "APPLIED" | "REJECTED" | "UNKNOWN") {
  await db.query("UPDATE agent_cart_ops SET state = $2, updated_at = now() WHERE id = $1 AND state = 'DISPATCHED'", [
    id,
    state,
  ]);
}

export const REVIEW_TTL_MS = 5 * 60_000;

/** A change still being sent cannot be settled. */
const RECONCILABLE = `SELECT review_challenge, review_snapshot, review_expires_at FROM agent_cart_ops
  WHERE id = $1 AND user_id = $2 AND conversation_id = $3
    AND (state = 'UNKNOWN' OR (state = 'DISPATCHED' AND updated_at < now() - interval '60 seconds'))
  FOR UPDATE`;

interface Review {
  review_challenge: string | null;
  review_snapshot: unknown;
  review_expires_at: Date | null;
}

/** Exactly what the user is shown, so that a later change to it can be told apart. */
const reviewed = ({ version, view }: Awaited<ReturnType<typeof cartSnapshot>>) =>
  JSON.parse(JSON.stringify({ version, restaurant: view.restaurant?.id ?? null, items: view.items, total: view.total }));

/** First step: shows the cart as it is now and issues the token for confirming that very cart. */
export async function reviewCartOp(shop: Commerce, userId: string, conversationId: string, id: string) {
  return transaction(shop.db, async (client) => {
    const cart = await cartSnapshot(shop, client, userId);
    const found = await client.query(RECONCILABLE, [id, userId, conversationId]);
    if (!found.rows.length) throw new AppError(409, "NOTHING_TO_RECONCILE");
    const expiresAt = new Date(shop.now().getTime() + REVIEW_TTL_MS);
    const { rows } = await client.query<{ review_challenge: string }>(
      `UPDATE agent_cart_ops SET review_challenge = gen_random_uuid(), review_snapshot = $2, review_expires_at = $3
        WHERE id = $1 RETURNING review_challenge`,
      [id, JSON.stringify(reviewed(cart)), expiresAt],
    );
    return { operationId: id, challenge: rows[0]!.review_challenge, expiresAt, cart: cart.view };
  });
}

/** Second step: ends the uncertainty, if the cart is still the one that was reviewed. */
export async function reconcileCartOp(
  shop: Commerce,
  userId: string,
  conversationId: string,
  id: string,
  challenge: string,
) {
  const outcome = await transaction(shop.db, async (client) => {
    // The cart stays locked, so it cannot change between the comparison and the commit.
    const cart = await cartSnapshot(shop, client, userId);
    const { rows } = await client.query<Review>(RECONCILABLE, [id, userId, conversationId]);
    const review = rows[0];
    if (!review) return { refused: "NOTHING_TO_RECONCILE" };
    if (review.review_challenge !== challenge) return { refused: "REVIEW_CHALLENGE_MISMATCH" };
    // Used up whatever follows. Refusals are returned, not thrown, so that this is committed.
    await client.query("UPDATE agent_cart_ops SET review_challenge = NULL WHERE id = $1", [id]);
    if (review.review_expires_at! <= shop.now()) return { refused: "REVIEW_EXPIRED" };
    if (!isDeepStrictEqual(review.review_snapshot, reviewed(cart))) return { refused: "CART_CHANGED" };
    await client.query("UPDATE agent_cart_ops SET state = 'RECONCILED', updated_at = now() WHERE id = $1", [id]);
    return { cart: cart.view };
  });
  if (!outcome.cart) throw new AppError(409, outcome.refused!);
  return { cart: outcome.cart };
}

export interface Cancellation {
  id: string;
  conversation_id: string;
  order_id: string;
  summary: Record<string, unknown>;
  state: "PENDING" | "EXECUTING" | "UNCERTAIN" | "CANCELLED" | "REFUSED" | "REJECTED" | "SUPERSEDED" | "EXPIRED";
  challenge: string;
  expires_at: Date;
  failure: string | null;
  withdrawn_at: Date | null;
  stale: boolean;
}

const CANCELLATION_COLUMNS = `id, conversation_id, order_id, summary, state, challenge, expires_at, failure,
  withdrawn_at, updated_at < now() - interval '60 seconds' AS stale`;

// A cancellation already pressed keeps its state, as its outcome is still unknown, but may not be
// sent again. Its age is left alone, so that an interrupted one can still be checked.
const SUPERSEDE_CANCELLATIONS = `UPDATE agent_cancellations
    SET state = CASE WHEN state = 'PENDING' THEN 'SUPERSEDED' ELSE state END,
        updated_at = CASE WHEN state = 'PENDING' THEN now() ELSE updated_at END,
        withdrawn_at = coalesce(withdrawn_at, now())
  WHERE user_id = $1 AND state IN ('PENDING', 'EXECUTING', 'UNCERTAIN')`;

/** Every new chat message withdraws earlier cancellation requests: intent has to be current. */
export async function supersedeCancellations(db: Db, userId: string) {
  await db.query(SUPERSEDE_CANCELLATIONS, [userId]);
}

export async function createCancellation(
  db: Db,
  userId: string,
  conversationId: string,
  input: { orderId: string; summary: Record<string, unknown>; expiresAt: Date },
  token: string,
) {
  return transaction(db, async (client) => {
    await lockApprovals(client, userId);
    if (!(await lockLease(client, { conversationId, token }))) return undefined;
    await client.query(SUPERSEDE_CANCELLATIONS, [userId]);
    const { rows } = await client.query<Cancellation>(
      `INSERT INTO agent_cancellations (conversation_id, user_id, order_id, summary, expires_at)
       VALUES ($1, $2, $3, $4, $5) RETURNING ${CANCELLATION_COLUMNS}`,
      [conversationId, userId, input.orderId, JSON.stringify(input.summary), input.expiresAt],
    );
    return rows[0]!;
  });
}

export async function readCancellation(db: Db, userId: string, conversationId: string, id: string) {
  const { rows } = await db.query<Cancellation>(
    `SELECT ${CANCELLATION_COLUMNS} FROM agent_cancellations WHERE id = $1 AND conversation_id = $2 AND user_id = $3`,
    [id, conversationId, userId],
  );
  return rows[0];
}

export async function openCancellation(db: Db, userId: string, conversationId: string, now: Date) {
  const { rows } = await db.query<Cancellation>(
    `SELECT ${CANCELLATION_COLUMNS} FROM agent_cancellations
      WHERE conversation_id = $1 AND user_id = $2
        AND (state IN ('EXECUTING', 'UNCERTAIN') OR (state = 'PENDING' AND expires_at > $3))
      ORDER BY created_at DESC LIMIT 1`,
    [conversationId, userId, now],
  );
  return rows[0];
}

/** Moves a cancellation on only from the given state and challenge. */
export async function moveCancellation(
  db: Db,
  cancellation: Cancellation,
  to: Cancellation["state"],
  failure?: string,
) {
  const { rows } = await db.query<Cancellation>(
    `UPDATE agent_cancellations SET state = $4, failure = $5, updated_at = now()
      WHERE id = $1 AND state = $2 AND challenge = $3
      RETURNING ${CANCELLATION_COLUMNS}`,
    [cancellation.id, cancellation.state, cancellation.challenge, to, failure ?? null],
  );
  return rows[0];
}

/**
 * Takes the right to send a cancellation. Only an authority that is neither withdrawn nor expired
 * gives it, from whatever state: recovery never revives one that has ended.
 */
export async function claimCancellation(db: Db, cancellation: Cancellation, now: Date) {
  const { rows } = await db.query<Cancellation>(
    `UPDATE agent_cancellations SET state = 'EXECUTING', updated_at = now()
      WHERE id = $1 AND state = $2 AND challenge = $3 AND withdrawn_at IS NULL AND expires_at > $4
        AND ($2 <> 'EXECUTING' OR updated_at < now() - interval '60 seconds')
      RETURNING ${CANCELLATION_COLUMNS}`,
    [cancellation.id, cancellation.state, cancellation.challenge, now],
  );
  return rows[0];
}

/** The same test, made by the shop inside the cancelling transaction. */
export async function assertCancellationAuthority(client: pg.PoolClient, cancellation: Cancellation, now: Date) {
  const { rows } = await client.query(
    `SELECT 1 FROM agent_cancellations
      WHERE id = $1 AND state = 'EXECUTING' AND challenge = $2 AND withdrawn_at IS NULL AND expires_at > $3
      FOR SHARE`,
    [cancellation.id, cancellation.challenge, now],
  );
  if (!rows.length) throw new AppError(409, "CANCELLATION_NOT_AUTHORIZED");
}
