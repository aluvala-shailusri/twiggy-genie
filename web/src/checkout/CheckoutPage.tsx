import { SetupPrompt } from "../profile/SetupPrompt";
import { useCallback, useEffect, useRef, useState } from "react";
import { isOrderId, placeOrder, previewOrder, previewSignature, type Preview } from "../api/orders";
import { HttpError } from "../api/http";
import { useAuth } from "../auth/AuthContext";
import { useCart } from "../cart/CartContext";
import { FIX_IN_PROFILE, refusalText } from "../cart/messages";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ErrorState, LoadingState } from "../components/States";
import { navigate } from "../router";
import { clearPendingFor, readPending, savePending } from "./pending";

/** Server codes that only checkout meets, besides the cart's own. */
const CHECKOUT_TEXT: Record<string, string> = {
  EMPTY_CART: "Your cart is empty.",
  CONFIRMATION_EXPIRED: "This review expired. Nothing was ordered.",
  CONFIRMATION_STALE: "Your cart, a price, your profile or the delivery estimate changed after you reviewed it. Nothing was ordered.",
  NOT_FOUND: "This review is no longer valid. Nothing was ordered.",
};

const explain = (error: HttpError) =>
  error.rateLimited
    ? `Too many requests. Wait ${error.retryAfterSeconds ? `about ${error.retryAfterSeconds} seconds` : "a moment"} and try again.`
    : error.code && CHECKOUT_TEXT[error.code]
      ? CHECKOUT_TEXT[error.code]!
      : refusalText(error.code);

type Phase =
  | { name: "reviewing" }
  | { name: "loading" }
  /** The review was refused or can't be used; `again` says whether a new review could help. */
  | { name: "blocked"; code: string | null; message: string; again: boolean }
  /** The request may or may not have reached the server, so nothing is claimed either way. */
  | { name: "unknown"; confirmationId: string };

/**
 * Review, then place. A review is a single-use confirmation from the server; ordering quotes it, and
 * nothing is said to be ordered until the server returns the order.
 */
export function CheckoutPage() {
  const auth = useAuth();
  const cart = useCart();
  const [preview, setPreview] = useState<Preview | null>(null);
  const owner = auth.account?.email ?? null;
  // A placement left unanswered (a reload, or leaving and coming back) is picked up again, never repeated by itself.
  const [phase, setPhase] = useState<Phase>(() => {
    const pending = readPending(owner);
    return pending ? { name: "unknown", confirmationId: pending.confirmationId } : { name: "loading" };
  });
  /** Until this moment the server has asked us to wait before the next try. */
  const [waitUntil, setWaitUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [agreed, setAgreed] = useState(false);
  const [second, setSecond] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [notice, setNotice] = useState("");
  const [expired, setExpired] = useState(false);
  // A second click lands before React has re-rendered, so the guard is a ref.
  const inflight = useRef(false);
  const previous = useRef<Preview | null>(null);
  /** False once the page has been left: a late answer then settles the stored record but touches nothing on screen. */
  const mounted = useRef(true);
  /** Which review or placement is the latest; an answer from an earlier one is ignored. */
  const generation = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => document.getElementById("checkout-title")?.focus({ preventScroll: true }), []);

  // When the button that had focus is replaced by an outcome (unknown, refused), focus follows to the page heading
  // instead of falling to the document, and the alert is read out as it appears.
  const settled = useRef(phase.name);
  useEffect(() => {
    if (settled.current !== phase.name && (phase.name === "unknown" || phase.name === "blocked")) document.getElementById("checkout-title")?.focus({ preventScroll: true });
    settled.current = phase.name;
  }, [phase.name]);

  const review = useCallback(async () => {
    const mine = ++generation.current;
    const stale = () => !mounted.current || generation.current !== mine;
    setPhase({ name: "loading" });
    setNotice("");
    setAgreed(false);
    setSecond(false);
    setExpired(false);
    try {
      const next = await previewOrder();
      // A review answered after the page was left, or after a newer review or a placement began, must not replace what is there.
      if (stale()) return;
      const before = previous.current;
      if (before) {
        const changed = next.items.filter((item) => {
          const old = before.items.find((i) => i.dishId === item.dishId);
          return old && old.unitPrice !== item.unitPrice;
        });
        setNotice(
          changed.length
            ? `Prices changed since your last review: ${changed.map((i) => `${i.name} ₹${before.items.find((o) => o.dishId === i.dishId)!.unitPrice} → ₹${i.unitPrice}`).join(", ")}.`
            : previewSignature(before) !== previewSignature(next)
              ? "Your order changed since your last review. Check the details below."
              : "",
        );
      }
      previous.current = next;
      setPreview(next);
      setPhase({ name: "reviewing" });
    } catch (raw) {
      if (stale()) return;
      const error = raw instanceof HttpError ? raw : new HttpError(0, null);
      if (error.unauthenticated) return void auth.sessionLost(error);
      setPreview(null);
      if (error.network) setPhase({ name: "blocked", code: null, message: "We couldn’t reach the server. Nothing was ordered.", again: true });
      else if (error.status >= 500 || error.status === 200) setPhase({ name: "blocked", code: null, message: "Something went wrong on our side. Nothing was ordered.", again: true });
      else setPhase({ name: "blocked", code: error.code, message: explain(error), again: error.rateLimited });
    }
    // `auth` changes with its own state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (phase.name !== "unknown") void review();
    // Only the first render decides between reviewing and recovering.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review]);

  // The button comes back by itself when the server's wait is over.
  useEffect(() => {
    if (waitUntil <= Date.now()) return;
    setNow(Date.now());
    const timer = setTimeout(() => setNow(Date.now()), waitUntil - Date.now() + 20);
    return () => clearTimeout(timer);
  }, [waitUntil]);

  // The clock only decides when to stop offering the button. The server judges expiry itself.
  useEffect(() => {
    if (!preview) return;
    const left = Date.parse(preview.expiresAt) - Date.now();
    if (left <= 0) return setExpired(true);
    const timer = setTimeout(() => setExpired(true), Math.min(left, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [preview]);

  async function place(confirmationId = preview?.confirmationId) {
    if (!confirmationId || inflight.current) return;
    inflight.current = true;
    generation.current++; // a review still on its way can no longer replace this placement
    // Everything this attempt does to the stored record is bound to this confirmation and this person.
    const who = owner ?? "";
    const settle = () => clearPendingFor(confirmationId, who);
    const here = () => mounted.current;
    setPlacing(true);
    setSecond(false);
    // Written before sending: if the page goes away mid-request, the way back to this answer survives.
    savePending({ confirmationId, owner: who, sentAt: Date.now() });
    try {
      const order = await placeOrder(confirmationId);
      settle();
      void cart.reload();
      // Someone who has left the page is not sent back to it by a late answer; the order is under Orders.
      if (here()) navigate({ name: "order", id: order.orderId });
    } catch (raw) {
      const error = raw instanceof HttpError ? raw : new HttpError(0, null);
      if (error.unauthenticated) return void auth.sessionLost(error); // still unanswered: the record stays
      if (error.status === 409 && error.code === "CONFIRMATION_USED") {
        // This confirmation already became an order, perhaps from an earlier try whose answer was lost.
        settle();
        // The id comes from an error body, so it is only followed if it is exactly an order id (a UUID); never cleaned or cut.
        const raw = error.details.orderId;
        const id = isOrderId(raw) ? raw : null;
        void cart.reload();
        if (!here()) return;
        if (id) return navigate({ name: "order", id });
        return setPhase({ name: "blocked", code: error.code, message: "This order was already placed. Find it under Orders.", again: false });
      }
      // No answer, or an answer that isn't one: the order may exist. Only the same confirmation may be retried.
      // An uncoded reply is not the server's answer either.
      if (error.network || error.status >= 500 || error.status === 200 || (!error.code && !error.rateLimited)) return here() ? setPhase({ name: "unknown", confirmationId }) : undefined;
      // Told to wait: nothing was placed by this try. The same confirmation stays good, whether this was the first try or a recovery.
      if (error.rateLimited) {
        if (!here()) return;
        setWaitUntil(Date.now() + (error.retryAfterSeconds ?? 3) * 1000);
        setNotice(explain(error));
        return;
      }
      settle();
      void cart.reload();
      if (!here()) return;
      const again = error.code === "CONFIRMATION_EXPIRED" || error.code === "CONFIRMATION_STALE" || error.code === "NOT_FOUND";
      setPhase({ name: "blocked", code: error.code, message: explain(error), again });
    } finally {
      inflight.current = false;
      if (here()) setPlacing(false);
    }
  }

  function start() {
    if (!preview || placing) return;
    setNotice("");
    if (preview.requiresExtraConfirmation) setSecond(true);
    else void place();
  }

  const blocked = phase.name === "blocked" ? phase : null;
  const reviewing = phase.name === "reviewing" && preview !== null;
  const waiting = waitUntil > now;

  return (
    <div className="page checkout-page">
      <a className="back-link" href="#/cart">
        <span aria-hidden="true">←</span> Back to cart
      </a>
      <SetupPrompt />
      <header className="menu-head">
        <p className="kicker">Checkout</p>
        <h1 id="checkout-title" tabIndex={-1}>
          Review your order
        </h1>
      </header>

      {phase.name === "loading" && <LoadingState label="Preparing your order review" count={2} />}

      {blocked && (
        <ErrorState
          title={blocked.code === "EMPTY_CART" ? "Your cart is empty" : "This order can’t be placed yet"}
          action={blocked.again ? { label: "Review again", onClick: () => void review() } : undefined}
        >
          {blocked.message}
          {blocked.code && FIX_IN_PROFILE.has(blocked.code) && (
            <>
              {" "}
              <a href="#/profile">Open profile</a>
            </>
          )}
          {blocked.code === "BUDGET_EXCEEDED" || blocked.code === "CART_STALE" || blocked.code === "EMPTY_CART" || blocked.code === "RESTAURANT_CLOSED" ? (
            <>
              {" "}
              <a href="#/cart">Back to cart</a>
            </>
          ) : null}
          {blocked.code === "CONFIRMATION_USED" && (
            <>
              {" "}
              <a href="#/orders">Open orders</a>
            </>
          )}
        </ErrorState>
      )}

      {phase.name === "unknown" && (
        <div className="banner-box" role="alert">
          <p>
            <strong>We couldn’t confirm whether your order was placed.</strong> Don’t order again from another screen: you may already have an order, so look in Orders first.
          </p>
          <p>
            <strong>Check again</strong> asks the server about the same review you already agreed to. If your first request never reached the server, this is the request that places that order, once. If it did, you will be taken to your order. If the review has run out, the server will say so. It can never place a second order.
          </p>
          {notice && (
            <p className="form-alert" role="status">
              {notice}
            </p>
          )}
          <div className="head-actions">
            <button type="button" className="button" disabled={placing || waiting} onClick={() => (setNotice(""), void place(phase.confirmationId))}>
              {placing ? "Checking…" : waiting ? "Please wait…" : "Check again"}
            </button>
            <a className="button button-quiet" href="#/orders">
              Look in Orders
            </a>
          </div>
        </div>
      )}

      {reviewing && (
        <>
          {notice && (
            <p className="banner-box" role="status">
              {notice}
            </p>
          )}
          <div className="cart-grid">
            <section className="panel" aria-labelledby="order-items-title">
              <h2 id="order-items-title">{preview.restaurant.name}</h2>
              <ul className="review-lines">
                {preview.items.map((item) => (
                  <li key={item.dishId}>
                    <span>
                      {item.quantity} × {item.name} <span className="field-hint">(₹{item.unitPrice} each)</span>
                    </span>
                    <span>₹{item.lineTotal}</span>
                  </li>
                ))}
              </ul>
              <p className="review-fees field-hint">
                <span>Delivery fee, taxes and other charges</span> <span>₹0 (none are charged)</span>
              </p>
              <p className="review-total">
                <span>Total</span>
                <span>₹{preview.total}</span>
              </p>
              <dl className="facts">
                <div>
                  <dt>Delivering to</dt>
                  <dd>{preview.address ?? "No address saved"}</dd>
                </div>
                <div>
                  <dt>Estimated delivery</dt>
                  <dd>about {preview.etaMinutes} min (the server’s estimate: preparation time plus travel)</dd>
                </div>
                <div>
                  <dt>Diet in force</dt>
                  <dd>{preview.effective.diet ?? "No restriction"}</dd>
                </div>
                <div>
                  <dt>Avoiding</dt>
                  <dd>{preview.effective.allergens.length ? preview.effective.allergens.map((a) => a.replaceAll("_", " ")).join(", ") : "Nothing listed"}</dd>
                </div>
                {preview.effective.maxTotal !== null && (
                  <div>
                    <dt>Budget cap</dt>
                    <dd>₹{preview.effective.maxTotal}</dd>
                  </div>
                )}
              </dl>
              {preview.address === null && (
                <p className="form-alert" role="status">
                  You haven’t saved a delivery address. <a href="#/profile">Add one in your profile</a> first, then review again.
                </p>
              )}
            </section>

            <aside className="panel summary" aria-labelledby="confirm-box-title">
              <h2 id="confirm-box-title">Place order</h2>
              <p className="field-hint">
                This review is valid until {new Date(preview.expiresAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })} and can be used once.
              </p>
              {expired && !placing ? (
                <>
                  <p className="form-alert" role="alert">
                    This review has expired. Nothing was ordered.
                  </p>
                  <button type="button" className="button wide" onClick={() => void review()}>
                    Review again
                  </button>
                </>
              ) : (
                <>
                  <label className="choice-line">
                    <input type="checkbox" checked={agreed} disabled={placing} onChange={(e) => setAgreed(e.target.checked)} />
                    <span>I’ve checked the items, address and total, and I want to place this order for ₹{preview.total}.</span>
                  </label>
                  <button type="button" className="button wide" disabled={!agreed || placing || waiting} aria-busy={placing} onClick={start}>
                    {placing ? "Placing your order…" : `Place order · ₹${preview.total}`}
                  </button>
                  <button type="button" className="button button-quiet wide" disabled={placing} onClick={() => void review()}>
                    Review again
                  </button>
                </>
              )}
            </aside>
          </div>

          {second && (
            <ConfirmDialog title="Confirm a high-value order" confirmLabel={`Yes, place ₹${preview.total} order`} cancelLabel="Go back" busy={placing} onConfirm={() => void place()} onCancel={() => setSecond(false)}>
              <p>
                This order is above ₹2,000, so it needs a second confirmation. It will place an order with {preview.restaurant.name} for <strong>₹{preview.total}</strong>.
              </p>
            </ConfirmDialog>
          )}
        </>
      )}
    </div>
  );
}
