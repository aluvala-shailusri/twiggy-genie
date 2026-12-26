/**
 * The only path to place_order. It runs on a structured request from the signed-in user,
 * never on anything a model, a tool result or a chat message says.
 */
import type { Db } from "../db/pool.js";
import { AppError, describeError } from "../errors.js";
import type { Commerce } from "../services/policy.js";
import { onHold, readSafety } from "../services/safety.js";
import { moveApproval, readApproval, type Approval } from "./store.js";
import type { OpenTools } from "./tools.js";

/** What the client may see. The confirmation ID stays on the server. */
export function approvalView(approval: Approval) {
  const open = approval.state === "PENDING" || approval.state === "AWAITING_SECOND";
  const recoverable = approval.state === "UNCERTAIN" || (approval.state === "PLACING" && approval.stale);
  return {
    approvalId: approval.id,
    status: approval.state,
    ...(open || recoverable ? { challenge: approval.challenge } : {}),
    ...(open ? { step: approval.state === "PENDING" ? 1 : 2 } : {}),
    requiresSecondApproval: approval.requires_second,
    preview: approval.preview,
    ...(approval.order_id ? { orderId: approval.order_id } : {}),
    ...(approval.failure ? { failure: approval.failure } : {}),
  };
}

export interface Decision {
  decision: "approve" | "reject";
  challenge: string;
}

const conflict = (code: string, approval: Approval) => new AppError(409, code, { status: approval.state });

export async function decide(
  shop: Commerce,
  openTools: OpenTools,
  userId: string,
  conversationId: string,
  approvalId: string,
  { decision, challenge }: Decision,
) {
  const db = shop.db;
  const approval = await readApproval(db, userId, conversationId, approvalId);
  if (!approval) throw new AppError(404, "NOT_FOUND");
  if (approval.challenge !== challenge) throw conflict("APPROVAL_CHALLENGE_MISMATCH", approval);
  const open = approval.state === "PENDING" || approval.state === "AWAITING_SECOND";

  if (decision === "reject") {
    const rejected = open && (await moveApproval(db, approval, approval.state, "REJECTED"));
    if (!rejected) throw conflict("APPROVAL_NOT_PENDING", approval);
    return { approval: approvalView(rejected) };
  }

  // Repeating the final approval reports the same order.
  if (approval.state === "PLACED") return { approval: approvalView(approval) };
  if (approval.state === "PLACING" && !approval.stale) throw conflict("APPROVAL_IN_PROGRESS", approval);
  const recovering = approval.state === "PLACING" || approval.state === "UNCERTAIN";
  if (!open && !recovering) throw conflict("APPROVAL_NOT_PENDING", approval);

  const now = shop.now();
  if (open && approval.expires_at <= now) {
    await moveApproval(db, approval, approval.state, "EXPIRED");
    throw new AppError(409, "APPROVAL_EXPIRED", { status: "EXPIRED" });
  }
  if (approval.state === "PENDING" && approval.requires_second) {
    const next = await moveApproval(db, approval, "PENDING", "AWAITING_SECOND", {
      newChallenge: true,
      unexpiredAt: now,
    });
    if (!next) throw conflict("APPROVAL_CONFLICT", approval);
    return { approval: approvalView(next) };
  }
  // Recovery ignores expiry: the shop itself refuses an unused, expired confirmation.
  const claimed = await moveApproval(db, approval, approval.state, "PLACING", recovering ? {} : { unexpiredAt: now });
  if (!claimed) throw conflict("APPROVAL_IN_PROGRESS", approval);
  return place(db, openTools, userId, claimed);
}

/**
 * Places the approved preview, or finds out what happened to it. Only ever repeats the same
 * confirmation ID, which the shop turns into at most one order.
 */
async function place(db: Db, openTools: OpenTools, userId: string, approval: Approval) {
  let order: Record<string, unknown> | undefined;
  let orderId: string | undefined;
  let failure: string | undefined;
  try {
    // The shop asks, inside the ordering transaction, whether a requirement is still open.
    const session = await openTools(userId, {
      changeGuard: async (client) => {
        if (onHold(await readSafety(client, userId))) throw new AppError(409, "RESTRICTION_UNRESOLVED");
      },
    });
    try {
      for (let attempt = 0; attempt < 2 && !orderId && !failure; attempt++) {
        try {
          const result = await session.call("place_order", { confirmationId: approval.confirmation_id });
          const { error } = result.data;
          if (!result.isError) {
            order = result.data;
            orderId = result.data.orderId;
          } else if (error === "CONFIRMATION_USED" && typeof result.data.orderId === "string") {
            orderId = result.data.orderId;
          } else if (error !== "INTERNAL_ERROR" && error !== "CONFIRMATION_USED" && typeof error === "string") {
            failure = error;
          }
        } catch (error) {
          console.error("Order placement gave no answer:", describeError(error));
        }
      }
      if (orderId && !order) {
        const tracked = await session.call("track_order", { orderId }).catch(() => undefined);
        if (tracked && !tracked.isError) order = tracked.data;
      }
    } finally {
      await session.close();
    }
  } catch (error) {
    console.error("Order placement failed:", describeError(error));
  }

  const state = orderId ? "PLACED" : failure ? "FAILED" : "UNCERTAIN";
  const done = await moveApproval(db, approval, "PLACING", state, { orderId, failure });
  // Another request moved it on first: report what is recorded, not what this one concluded.
  const current = done ?? (await readApproval(db, userId, approval.conversation_id, approval.id)) ?? approval;
  return { approval: approvalView(current), ...(order ? { order } : {}) };
}
