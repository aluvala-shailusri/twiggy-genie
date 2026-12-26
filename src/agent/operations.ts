/**
 * The ledger of logical operations: one per user and operation ID, whichever conversation or
 * message ID carries it. An operation is bound to what it first asked and first attempted, one turn
 * at a time may send its changes, and what committed is recorded in the transaction that changed the cart.
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { transaction, type Db } from "../db/pool.js";
import { AppError } from "../errors.js";
import { dispatchCartOp, lockLease, type Lease } from "./store.js";

export interface Change {
  dishId: string;
  name: string;
  quantity?: number;
  setQuantity?: number;
}

/** The arguments that make a cart change what it is. `restrictions` can only tighten, so is not one. */
export interface Attempt {
  tool: "add_to_cart";
  dishId: string;
  quantity?: number;
  setQuantity?: number;
  replaceCart: boolean;
}

export interface Action extends Attempt {
  name: string;
  state: "NOT_SENT" | "SENT" | "OK" | "REJECTED" | "UNKNOWN";
  /** The shop's refusal code. */
  error?: string;
}

/** How an operation stands. PARTIAL: some of it was carried out and some of it was not. */
export type OperationStatus = "COMPLETED" | "PARTIAL" | "PENDING" | "UNCERTAIN" | "REJECTED";

export function attempt(args: Record<string, unknown>): Attempt {
  const { quantity, setQuantity } = args as Partial<Attempt>;
  return {
    tool: "add_to_cart",
    dishId: String(args.dishId).trim(),
    ...(quantity === undefined ? { setQuantity } : { quantity }),
    replaceCart: args.replaceCart === true,
  };
}

const sameAttempt = (a: Attempt, b: Attempt) =>
  a.tool === b.tool &&
  a.dishId === b.dishId &&
  a.quantity === b.quantity &&
  a.setQuantity === b.setQuantity &&
  a.replaceCart === b.replaceCart;

export interface Operation {
  state: "OPEN" | "DISPATCHED" | "APPLIED" | "NOOP" | "REJECTED" | "UNKNOWN";
  requestHash: string | null;
  turnToken: string | null;
  changes: Change[];
  actions: Action[];
  /** Whether the turn that attempts or sends it is still running. */
  running: boolean;
}

/** The request itself, so that spacing and letter case do not make it another one. */
export const requestHash = (message: string) =>
  createHash("sha256").update(message.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase()).digest("hex");

export const conflicts = (operation: Operation, hash: string) =>
  operation.requestHash !== null && operation.requestHash !== hash;

export async function readOperation(db: Db | pg.PoolClient, userId: string, operationId: string) {
  const { rows } = await db.query<Operation>(
    `SELECT o.state, o.request_hash AS "requestHash", o.turn_token AS "turnToken", o.changes, o.actions,
            EXISTS (SELECT 1 FROM agent_conversations c
                     WHERE c.id = o.conversation_id AND c.turn_token = o.turn_token
                       AND c.turn_expires_at > clock_timestamp()) AS running
       FROM agent_operations o WHERE o.user_id = $1 AND o.operation_id = $2`,
    [userId, operationId],
  );
  return rows[0];
}

/**
 * Admits a request: binds the ID to it, unless an earlier request already has it, and tells it in
 * the same statement who holds the operation. No step lies between the two in which that could
 * change. The update changes nothing; it waits for any write under way and returns the row as that
 * write left it. An owner that took the row during the wait is newer than this statement's view of
 * the conversations, so it counts as running.
 */
export async function openOperation(db: Db, userId: string, operationId: string, messageId: string, hash: string) {
  const { rows } = await db.query<Operation>(
    `WITH earlier AS (SELECT turn_token FROM agent_operations WHERE user_id = $1 AND operation_id = $2),
     admitted AS (
       INSERT INTO agent_operations (user_id, operation_id, message_id, request_hash) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, operation_id) DO UPDATE SET request_hash = agent_operations.request_hash
       RETURNING state, request_hash, conversation_id, turn_token, changes, actions
     )
     SELECT o.state, o.request_hash AS "requestHash", o.turn_token AS "turnToken", o.changes, o.actions,
            o.turn_token IS DISTINCT FROM (SELECT turn_token FROM earlier)
              OR EXISTS (SELECT 1 FROM agent_conversations c
                          WHERE c.id = o.conversation_id AND c.turn_token = o.turn_token
                            AND c.turn_expires_at > clock_timestamp()) AS running
       FROM admitted o`,
    [userId, operationId, messageId, hash],
  );
  return rows[0]!;
}

/** Each part of an operation by what became of it. A committed change is done, whatever else is said. */
export function breakdown({ changes, actions }: Pick<Operation, "changes" | "actions">) {
  const committed = new Set(changes.map((change) => change.dishId));
  const rest = actions.filter((action) => !committed.has(action.dishId));
  return {
    done: [...changes, ...rest.filter((action) => action.state === "OK")],
    rejected: rest.filter((action) => action.state === "REJECTED" || action.state === "NOT_SENT"),
    unconfirmed: rest.filter((action) => action.state === "SENT" || action.state === "UNKNOWN"),
  };
}

/** What the records show came of it. Undefined when nothing was carried out or left open. */
export function outcomeOf(operation: Operation): OperationStatus | undefined {
  const { done, rejected, unconfirmed } = breakdown(operation);
  if (unconfirmed.length) return "UNCERTAIN";
  if (done.length) return rejected.length ? "PARTIAL" : "COMPLETED";
  // Operations recorded without their actions have only their state.
  if (operation.state === "APPLIED" || operation.state === "NOOP") return "COMPLETED";
  return operation.state === "OPEN" || operation.state === "REJECTED" ? undefined : "UNCERTAIN";
}

/**
 * Where an operation stands for a turn that did not send it. Undefined when nothing was sent, or
 * the shop definitely refused all of it: the same request may then be tried again.
 */
export function statusOf(operation: Operation): OperationStatus | undefined {
  if (operation.state === "OPEN") return undefined;
  return operation.running ? "PENDING" : outcomeOf(operation);
}

/** A request's admission: who held the operation then. Kept for the whole turn and never read again. */
export type Seen = Pick<Operation, "turnToken" | "running">;

/**
 * Whether this turn may hold the operation, judged under its row lock. It may if it already does,
 * or if the holder is still the one it found on arrival and that one had finished by then. So a
 * request that began before an attempt ended never takes it over, however late it proposes.
 */
const mayHold = (operation: Operation, token: string, seen: Seen) =>
  operation.turnToken === token ||
  (operation.turnToken === seen.turnToken && !seen.running && !statusOf(operation));

/**
 * Records what this turn is about to attempt, before any of it is sent, and gives it the operation.
 * The first turn to do so defines it; any other may only repeat those arguments. An entry is never
 * rewritten, not even by the turn that made it: `dispatchOperation` refuses a call that differs.
 * Nothing is written on "CONFLICT" (another turn's arguments differ) or "TAKEN" (another turn has
 * it). A turn that has lost its lease writes nothing either.
 */
export async function recordAttempts(
  db: Db,
  userId: string,
  operationId: string,
  lease: Lease,
  seen: Seen,
  attempts: Attempt[],
): Promise<"RECORDED" | "CONFLICT" | "TAKEN"> {
  return transaction(db, async (client) => {
    if (!(await lockLease(client, lease))) return "RECORDED";
    const { rows } = await client.query<{ planToken: string | null }>(
      `SELECT plan_token AS "planToken" FROM agent_operations
        WHERE user_id = $1 AND operation_id = $2 FOR UPDATE`,
      [userId, operationId],
    );
    const operation = (await readOperation(client, userId, operationId))!;
    const planner = rows[0]!.planToken ?? lease.token;
    const actions = [...operation.actions];
    for (const next of attempts) {
      const earlier = actions.find((action) => action.dishId === next.dishId);
      if (planner !== lease.token) {
        if (!earlier || !sameAttempt(earlier, next)) return "CONFLICT";
      } else if (!earlier) {
        const dish = await client.query<{ name: string }>("SELECT name FROM dishes WHERE id = $1", [next.dishId]);
        actions.push({ ...next, name: dish.rows[0]?.name ?? next.dishId, state: "NOT_SENT" });
      }
    }
    if (!mayHold(operation, lease.token, seen)) return "TAKEN";
    await client.query(
      `UPDATE agent_operations SET actions = $3, plan_token = $4, conversation_id = $5, turn_token = $6
        WHERE user_id = $1 AND operation_id = $2`,
      [userId, operationId, JSON.stringify(actions), planner, lease.conversationId, lease.token],
    );
    return "RECORDED";
  });
}

/** Changes one dish's entry, keeping the others and their order. */
const SET_ACTION = `(SELECT coalesce(jsonb_agg(CASE WHEN a ->> 'dishId' = $4 THEN a || $5::jsonb ELSE a END ORDER BY n), '[]')
                       FROM jsonb_array_elements(actions) WITH ORDINALITY AS t(a, n))`;

/**
 * Takes the operation for this turn and records the change about to be sent, together or not at
 * all. "TAKEN" means another turn has it, "FROZEN" that these are not the arguments recorded for
 * the dish; otherwise as `dispatchCartOp`.
 */
export async function dispatchOperation(
  db: Db,
  userId: string,
  operationId: string,
  lease: Lease,
  seen: Seen,
  messageId: string,
  dishId: string,
  args: Record<string, unknown>,
) {
  const notSent = new Error("not sent");
  let refusal: "DUPLICATE" | undefined;
  try {
    return await transaction(db, async (client) => {
      await client.query("SELECT 1 FROM agent_operations WHERE user_id = $1 AND operation_id = $2 FOR UPDATE", [
        userId,
        operationId,
      ]);
      const operation = (await readOperation(client, userId, operationId))!;
      if (!mayHold(operation, lease.token, seen)) return "TAKEN" as const;
      const recorded = operation.actions.find((action) => action.dishId === dishId);
      if (recorded && !sameAttempt(recorded, attempt(args))) return "FROZEN" as const;
      await client.query(
        `UPDATE agent_operations
            SET conversation_id = $3, turn_token = $4, state = CASE WHEN state = 'APPLIED' THEN state ELSE 'DISPATCHED' END
          WHERE user_id = $1 AND operation_id = $2`,
        [userId, operationId, lease.conversationId, lease.token],
      );
      const sent = await dispatchCartOp(client, userId, lease, messageId, dishId, args);
      if (typeof sent === "object") {
        await client.query(`UPDATE agent_operations SET actions = ${SET_ACTION} WHERE user_id = $1 AND operation_id = $2 AND turn_token = $3`, [
          userId,
          operationId,
          lease.token,
          dishId,
          JSON.stringify({ state: "SENT", error: null }),
        ]);
        return sent;
      }
      refusal = sent;
      // Nothing is sent, so the operation is not taken either.
      throw notSent;
    });
  } catch (error) {
    if (error !== notSent) throw error;
    return refusal;
  }
}

/** Inside the transaction that changes the cart, so it is recorded exactly when the change is. */
export async function commitChange(
  client: pg.PoolClient,
  userId: string,
  operationId: string,
  token: string,
  change: Change,
) {
  const { rowCount } = await client.query(
    `UPDATE agent_operations SET state = 'APPLIED', changes = changes || $4::jsonb
      WHERE user_id = $1 AND operation_id = $2 AND turn_token = $3`,
    [userId, operationId, token, JSON.stringify([change])],
  );
  if (rowCount !== 1) throw new AppError(409, "DUPLICATE_OPERATION");
}

/** What the shop answered for one dish. A committed change stays committed whatever follows it. */
export async function settleOperation(
  db: Db,
  userId: string,
  operationId: string,
  token: string,
  dishId: string,
  answer: { state: "OK" | "REJECTED" | "UNKNOWN"; error?: string },
) {
  const state = answer.state === "OK" ? "NOOP" : answer.state;
  await db.query(
    `UPDATE agent_operations SET state = CASE WHEN state = 'DISPATCHED' THEN $6 ELSE state END, actions = ${SET_ACTION}
      WHERE user_id = $1 AND operation_id = $2 AND turn_token = $3`,
    [userId, operationId, token, dishId, JSON.stringify(answer), state],
  );
}

/** Whether the ledger shows that this cart change, whose answer may be missing, was committed. */
export async function hasCommitted(db: Db, cartOpId: string) {
  const { rows } = await db.query(
    `SELECT 1 FROM agent_cart_ops c
       JOIN agent_operations o ON o.user_id = c.user_id AND o.turn_token = c.turn_token
      WHERE c.id = $1 AND o.changes @> jsonb_build_array(jsonb_build_object('dishId', c.dish_id))`,
    [cartOpId],
  );
  return rows.length > 0;
}
