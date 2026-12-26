/**
 * The only path to cancel_order from chat. The model can propose a cancellation; only a
 * structured request from the signed-in user, naming that proposal, carries it out.
 */
import type { Db } from "../db/pool.js";
import { AppError, describeError } from "../errors.js";
import { trackOrder } from "../services/orders.js";
import type { Commerce } from "../services/policy.js";
import type { Decision } from "./approval.js";
import {
  assertCancellationAuthority,
  claimCancellation,
  moveCancellation,
  readCancellation,
  type Cancellation,
} from "./store.js";
import type { OpenTools } from "./tools.js";

export const CANCELLATION_TTL_MS = 5 * 60_000;

export function cancellationView(cancellation: Cancellation) {
  const actionable =
    cancellation.state === "PENDING" ||
    cancellation.state === "UNCERTAIN" ||
    (cancellation.state === "EXECUTING" && cancellation.stale);
  return {
    cancellationId: cancellation.id,
    status: cancellation.state,
    ...(actionable ? { challenge: cancellation.challenge } : {}),
    orderId: cancellation.order_id,
    order: cancellation.summary,
    ...(cancellation.failure ? { failure: cancellation.failure } : {}),
  };
}

export async function decideCancellation(
  shop: Commerce,
  openTools: OpenTools,
  userId: string,
  conversationId: string,
  cancellationId: string,
  { decision, challenge }: Decision,
) {
  const db: Db = shop.db;
  const found = await readCancellation(db, userId, conversationId, cancellationId);
  if (!found) throw new AppError(404, "NOT_FOUND");
  const conflict = (code: string, status = found.state) => new AppError(409, code, { status });
  if (found.challenge !== challenge) throw conflict("CANCELLATION_CHALLENGE_MISMATCH");

  // A replayed confirmation reports the recorded result and does nothing.
  if (decision === "approve" && (found.state === "CANCELLED" || found.state === "REFUSED")) {
    return { cancellation: cancellationView(found) };
  }
  const notPending = decision === "reject" ? "CANCELLATION_NOT_PENDING" : undefined;
  if (found.state === "EXECUTING" && !found.stale) throw conflict(notPending ?? "CANCELLATION_IN_PROGRESS");
  if (!["PENDING", "EXECUTING", "UNCERTAIN"].includes(found.state)) {
    throw conflict("CANCELLATION_NOT_PENDING");
  }

  // Finding out what an earlier attempt did only reads the order, and needs no authority to cancel.
  if (found.state !== "PENDING") {
    const order = await trackOrder(shop, userId, found.order_id);
    if (order.status === "CANCELLED") {
      const done = (await moveCancellation(db, found, "CANCELLED")) ?? found;
      return { cancellation: cancellationView(done), order };
    }
  }

  const now = shop.now();
  const ended =
    decision === "reject" ? "REJECTED" : found.withdrawn_at ? "SUPERSEDED" : found.expires_at <= now ? "EXPIRED" : undefined;
  if (ended) {
    const closed = await moveCancellation(db, found, ended);
    if (decision === "reject") {
      if (!closed) throw conflict("CANCELLATION_NOT_PENDING");
      return { cancellation: cancellationView(closed) };
    }
    throw conflict(ended === "EXPIRED" ? "CANCELLATION_EXPIRED" : "CANCELLATION_WITHDRAWN", ended);
  }
  const claimed = await claimCancellation(db, found, now);
  if (!claimed) throw conflict("CANCELLATION_IN_PROGRESS");

  let state: Cancellation["state"] = "UNCERTAIN";
  let failure: string | undefined;
  let order: Record<string, unknown> | undefined;
  try {
    // The shop asks again, at the moment of cancelling, whether this authority still stands.
    const session = await openTools(userId, {
      guard: (client) => assertCancellationAuthority(client, claimed, shop.now()),
    });
    try {
      const result = await session.call("cancel_order", { orderId: claimed.order_id });
      const { error } = result.data;
      if (!result.isError && result.data.status === "CANCELLED") {
        state = "CANCELLED";
        order = result.data;
      } else if (error === "CANCELLATION_NOT_AUTHORIZED") {
        state = claimed.expires_at <= shop.now() ? "EXPIRED" : "SUPERSEDED";
      } else if (result.isError && typeof error === "string" && error !== "INTERNAL_ERROR") {
        state = "REFUSED";
        failure = error;
      }
    } finally {
      await session.close();
    }
  } catch (error) {
    console.error("Order cancellation gave no answer:", describeError(error));
  }
  const done = await moveCancellation(db, claimed, state, failure);
  const current = done ?? (await readCancellation(db, userId, conversationId, cancellationId)) ?? claimed;
  return { cancellation: cancellationView(current), ...(order ? { order } : {}) };
}
