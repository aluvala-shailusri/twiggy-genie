import type { Approval, Cancellation, CardLine, CartReview, Proposal } from "../api/chat";
import { orderHref } from "../router";

const rupees = (value: number | null) => (value === null ? "" : `₹${value}`);

function Lines({ items, total }: { items: CardLine[]; total: number | null }) {
  return (
    <>
      <ul className="chat-lines">
        {items.map((item, i) => (
          <li key={`${item.name}-${i}`}>
            <span>
              {item.quantity} × {item.name}
            </span>
            <span>{rupees(item.lineTotal)}</span>
          </li>
        ))}
      </ul>
      {total !== null && (
        <p className="review-total">
          <span>Total</span>
          <span>{rupees(total)}</span>
        </p>
      )}
    </>
  );
}

/** Messages for outcomes the server reported; the card never invents one. */
const CLOSED: Record<string, string> = {
  REJECTED: "You declined this order. Nothing was placed.",
  EXPIRED: "This approval expired. Nothing was placed. Ask Genie to prepare it again.",
  SUPERSEDED: "This approval was replaced by a newer one.",
  FAILED: "The order could not be placed. Nothing was charged.",
};

export function ApprovalCard({ approval, busy, error, onDecide }: { approval: Approval; busy: boolean; error: string; onDecide: (decision: "approve" | "reject") => void }) {
  const open = approval.status === "PENDING" || approval.status === "AWAITING_SECOND";
  const recover = (approval.status === "UNCERTAIN" || approval.status === "PLACING") && approval.challenge !== null;
  const second = approval.status === "AWAITING_SECOND";
  return (
    <section className="panel chat-card" aria-label="Order approval">
      <h3>{second ? "Confirm this high-value order" : "Approve this order?"}</h3>
      {approval.restaurant && <p className="meta">From {approval.restaurant}</p>}
      <Lines items={approval.items} total={approval.total} />
      {approval.address && <p className="meta">Deliver to {approval.address}</p>}
      {open && approval.requiresSecondApproval && (
        <p className="field-hint">{second ? "This is a large order, so it needs a second confirmation." : "This is a large order, so you will be asked to confirm twice."}</p>
      )}
      {open && (
        <div className="chat-actions">
          <button type="button" className="button" disabled={busy} onClick={() => onDecide("approve")}>
            {busy ? "Working…" : second ? "Confirm and place order" : approval.requiresSecondApproval ? "Approve" : "Approve and place order"}
          </button>
          <button type="button" className="button button-quiet" disabled={busy} onClick={() => onDecide("reject")}>
            Decline
          </button>
        </div>
      )}
      {recover && (
        <>
          <p role="status">We couldn’t confirm whether this order went through. If it didn’t, this will place the order you already approved. It can never place a second one.</p>
          <div className="chat-actions">
            <button type="button" className="button" disabled={busy} onClick={() => onDecide("approve")}>
              {busy ? "Working…" : "Check and complete this order"}
            </button>
          </div>
        </>
      )}
      {approval.status === "PLACING" && !recover && <p role="status">Your order is being placed…</p>}
      {approval.status === "PLACED" && (
        <p role="status">
          Order placed.{" "}
          {approval.orderId && (
            <>
              Order ID: <code className="order-id">{approval.orderId}</code>. <a href={orderHref(approval.orderId)}>View your order</a>
            </>
          )}
        </p>
      )}
      {CLOSED[approval.status] && <p role="status">{CLOSED[approval.status]}</p>}
      {error && (
        <p className="form-alert" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

const KIND: Record<string, string> = {
  clear: "Empty your cart?",
  replace: "Replace your cart?",
  update: "Change your cart?",
};

export function ProposalCard({ proposal, busy, error, onDecide }: { proposal: Proposal; busy: boolean; error: string; onDecide: (decision: "confirm" | "keep") => void }) {
  const pending = proposal.status === "PENDING";
  return (
    <section className="panel chat-card" aria-label="Cart change">
      <h3>{KIND[proposal.kind] ?? "Change your cart?"}</h3>
      {proposal.current && proposal.current.items.length > 0 && (
        <div>
          <p className="meta">Now in your cart{proposal.current.restaurant ? ` (${proposal.current.restaurant})` : ""}</p>
          <Lines items={proposal.current.items} total={proposal.current.total} />
        </div>
      )}
      <div>
        <p className="meta">{proposal.items.length ? `After this change${proposal.restaurant ? ` (${proposal.restaurant})` : ""}` : "After this change: empty"}</p>
        {proposal.items.length > 0 && <Lines items={proposal.items} total={proposal.total} />}
      </div>
      {pending && (
        <div className="chat-actions">
          <button type="button" className="button" disabled={busy} onClick={() => onDecide("confirm")}>
            {busy ? "Working…" : "Confirm change"}
          </button>
          <button type="button" className="button button-quiet" disabled={busy} onClick={() => onDecide("keep")}>
            Keep my cart
          </button>
        </div>
      )}
      {proposal.status === "CONFIRMED" && <p role="status">Your cart was changed.</p>}
      {proposal.status === "KEPT" && <p role="status">Your cart was kept as it was.</p>}
      {(proposal.status === "EXPIRED" || proposal.status === "SUPERSEDED" || proposal.status === "FAILED") && (
        <p role="status">This change is no longer available and your cart was not changed. Ask Genie again if you still want it.</p>
      )}
      {error && (
        <p className="form-alert" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

export function CancellationCard({ cancellation, busy, error, onDecide }: { cancellation: Cancellation; busy: boolean; error: string; onDecide: (decision: "approve" | "reject") => void }) {
  const actionable = cancellation.challenge !== null && ["PENDING", "UNCERTAIN", "EXECUTING"].includes(cancellation.status);
  return (
    <section className="panel chat-card" aria-label="Order cancellation">
      <h3>{cancellation.status === "PENDING" ? "Cancel this order?" : "Order cancellation"}</h3>
      {cancellation.orderId && (
        <p className="meta">
          <a href={orderHref(cancellation.orderId)}>View the order</a>
        </p>
      )}
      {actionable && (
        <div className="chat-actions">
          <button type="button" className="button danger" disabled={busy} onClick={() => onDecide("approve")}>
            {busy ? "Working…" : cancellation.status === "PENDING" ? "Cancel the order" : "Check the cancellation"}
          </button>
          {cancellation.status === "PENDING" && (
            <button type="button" className="button button-quiet" disabled={busy} onClick={() => onDecide("reject")}>
              Keep the order
            </button>
          )}
        </div>
      )}
      {cancellation.status === "CANCELLED" && <p role="status">The order was cancelled.</p>}
      {cancellation.status === "REJECTED" && <p role="status">The order was kept.</p>}
      {["REFUSED", "EXPIRED", "SUPERSEDED"].includes(cancellation.status) && <p role="status">The order was not cancelled.</p>}
      {error && (
        <p className="form-alert" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

const REVIEW_ERRORS: Record<string, string> = {
  REVIEW_EXPIRED: "That review expired, so nothing was confirmed. Review your cart again.",
  CART_CHANGED: "Your cart changed after you reviewed it, so nothing was confirmed. Review it again.",
  REVIEW_CHALLENGE_MISMATCH: "That review is no longer current, so nothing was confirmed. Review your cart again.",
  NOTHING_TO_RECONCILE: "Genie’s change may still be in progress. Wait a minute, then review your cart again.",
};
export const reviewErrorText = (code: string | null | undefined, fallback: string) => (code && REVIEW_ERRORS[code]) || fallback;

/**
 * A cart change from Genie whose result is unknown. The user reviews the cart as it is now, then
 * says it is right. Nothing is replayed and nothing is claimed until the server confirms.
 */
export function ReconciliationCard({
  review,
  done,
  busy,
  error,
  onReview,
  onConfirm,
}: {
  review: CartReview | null;
  done: boolean;
  busy: boolean;
  error: string;
  onReview: () => void;
  onConfirm: () => void;
}) {
  return (
    <section className="panel chat-card" aria-label="Cart check">
      <h3>Check your cart</h3>
      {done ? (
        <p role="status">Thanks. The server recorded that you checked your cart. You can continue.</p>
      ) : (
        <>
          <p>
            A cart change from this conversation has no known result. Genie won’t repeat it. Review your cart as it is now, then confirm it is what you expect.
          </p>
          {review && (
            <>
              {review.cart.items.length > 0 ? (
                <>
                  {review.cart.restaurant && <p className="meta">From {review.cart.restaurant.name}</p>}
                  <Lines items={review.cart.items} total={review.cart.total} />
                </>
              ) : (
                <p className="meta">Your cart is empty.</p>
              )}
            </>
          )}
          <div className="chat-actions">
            {review ? (
              <>
                <button type="button" className="button" disabled={busy} onClick={onConfirm}>
                  {busy ? "Working…" : "This is my cart as it should be"}
                </button>
                <button type="button" className="button button-quiet" disabled={busy} onClick={onReview}>
                  Review again
                </button>
              </>
            ) : (
              <button type="button" className="button" disabled={busy} onClick={onReview}>
                {busy ? "Working…" : "Review my cart"}
              </button>
            )}
          </div>
        </>
      )}
      {error && (
        <p className="form-alert" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
