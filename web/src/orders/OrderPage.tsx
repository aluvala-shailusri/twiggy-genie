import { useCallback, useEffect, useRef, useState } from "react";
import { cancelOrder, getOrder, type Order } from "../api/orders";
import { HttpError } from "../api/http";
import { useAuth } from "../auth/AuthContext";
import { useCart } from "../cart/CartContext";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ErrorState, LoadingState } from "../components/States";
import { menuHref } from "../router";
import { clearUncertain, isUncertain, markUncertain } from "./uncertain";
import { CANCELLABLE, StatusBadge, STATUS_LABEL, TERMINAL, Timeline, when } from "./status";

const POLL_MS = 15_000;

type NoteKind = "cancelled" | "not-cancelled" | "moved-on";
type Note = { kind: NoteKind; text: string };

type Load = { status: "loading" } | { status: "ready"; order: Order } | { status: "error"; error: HttpError };

/** Why an order can't be cancelled, from the state the server reports. */
const WHY: Record<string, string> = {
  OUT_FOR_DELIVERY: "It is already out for delivery, and an order can only be cancelled until then.",
  DELIVERED: "It has already been delivered.",
  CANCELLED: "It has already been cancelled.",
};

/**
 * An order's timeline only ever grows, so an answer with fewer recorded steps than the one on screen
 * was read earlier and arrived late. It must never replace the newer state.
 */
export const isNewer = (next: Order, shown: Order | null) => !shown || next.timeline.length >= shown.timeline.length;

/** One order as the server last reported it, refreshed in place without inventing any step. */
export function OrderPage({ id }: { id: string }) {
  const auth = useAuth();
  const cart = useCart();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [stale, setStale] = useState(false);
  const [asking, setAsking] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [dialogError, setDialogError] = useState("");
  const [note, setNote] = useState<Note | null>(null);
  const [checked, setChecked] = useState<Date | null>(null);
  /** Set when a cancellation's outcome is unknown; see `reconcile` for what can end it. */
  const [uncertain, setUncertain] = useState(false);
  /** What the latest read showed while the doubt is still open, so the person can see why it is not settled. */
  const [held, setHeld] = useState<Order["status"] | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const busy = useRef(false);
  const shown = useRef<Order | null>(null);
  /** True while a cancellation whose outcome is unknown is unresolved. */
  const doubt = useRef(false);
  const current = useRef(id);
  current.current = id;
  /** Who is signed in. A doubt about a cancellation belongs to this account and this order only. */
  const owner = auth.account?.email ?? null;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;

  /** Moves focus to the order heading once it exists (it does not while the order is still loading). */
  const headed = useRef<string | null>(null);
  const ready = load.status === "ready";
  useEffect(() => {
    if (ready && headed.current !== id && shown.current?.orderId === id) {
      headed.current = id;
      document.getElementById("order-title")?.focus({ preventScroll: true });
    }
  }, [ready, id]);
  useEffect(() => {
    if (focusTick) document.getElementById("order-title")?.focus({ preventScroll: true });
  }, [focusTick]);

  /** Shows an answer unless it is older than what is already shown. Returns what is on screen afterwards. */
  const show = useCallback((order: Order) => {
    if (isNewer(order, shown.current)) {
      shown.current = order;
      setLoad({ status: "ready", order });
    }
    return shown.current!;
  }, []);

  /**
   * Applies what the newest known state of the order says about a cancellation that was in doubt, and
   * clears any notice that state contradicts.
   *
   * - CANCELLED is final and authoritative, however old the read that produced it: the doubt is over.
   * - A status past the point of cancelling (out for delivery, delivered) means the request cannot have
   *   succeeded: the server refuses to cancel from there, so the doubt is over the other way.
   * - A still-cancellable status proves nothing, however long ago the request was given up on. The
   *   backend sets no bound on how long a cancellation may take to commit (no statement, lock or request
   *   timeout), so a read that still shows the order as cancellable can never show the request failed.
   *   The doubt stays open, polling goes on, and nothing is claimed. Nothing here ever sends another cancellation.
   */
  const reconcile = useCallback((order: Order) => {
    const open = doubt.current;
    // The server's state settles the doubt (below), and the stored record goes with it.
    const settled = () => ownerRef.current && clearUncertain(ownerRef.current, order.orderId);
    if (order.status === "CANCELLED") {
      doubt.current = false;
      settled();
      setUncertain(false);
      setHeld(null);
      setNote((prev) => (open || (prev && prev.kind !== "cancelled") ? { kind: "cancelled", text: "Your order was cancelled." } : prev));
      if (open) setFocusTick((n) => n + 1);
      return;
    }
    if (!open) return;
    if (!CANCELLABLE.has(order.status)) {
      doubt.current = false;
      settled();
      setUncertain(false);
      setHeld(null);
      setNote({ kind: "not-cancelled", text: `Your order was not cancelled. ${STATUS_LABEL[order.status]}. ${WHY[order.status] ?? ""}` });
      setFocusTick((n) => n + 1);
    } else {
      setHeld(order.status);
    }
  }, []);

  /** Asks the server for the order. A failed refresh keeps showing the last answer, and says so. */
  const refresh = useCallback(async () => {
    try {
      const fetched = await getOrder(id);
      if (current.current !== id) return undefined;
      // `show` returns the newest state known, so a late answer is judged by what is on screen, not by itself.
      const order = show(fetched);
      setStale(false);
      setChecked(new Date());
      reconcile(order);
      return order;
    } catch (raw) {
      if (current.current !== id) return undefined;
      const error = raw instanceof HttpError ? raw : new HttpError(0, null);
      if (error.unauthenticated) return void auth.sessionLost(error);
      setLoad((now) => (now.status === "ready" ? now : { status: "error", error }));
      setStale(true);
      return undefined;
    }
    // `auth` changes with its own state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, show, reconcile]);

  useEffect(() => {
    shown.current = null;
    // A cancellation left in doubt (before a reload, a sign-out or a lost session) is still in doubt, for this account and this order.
    const restored = isUncertain(ownerRef.current, id);
    doubt.current = restored;
    setUncertain(restored);
    setHeld(null);
    setNote(null);
    setAsking(false);
    setLoad({ status: "loading" });
    void refresh();
  }, [refresh, attempt]);

  const order = load.status === "ready" ? load.order : null;
  const live = order !== null && !TERMINAL.has(order.status);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => document.visibilityState === "visible" && void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [live, refresh]);

  async function cancel() {
    if (busy.current || uncertain) return;
    busy.current = true;
    setCancelling(true);
    setDialogError("");
    // Bound to who sent it and to which order, whatever the page is showing when the answer arrives.
    const who = ownerRef.current ?? "";
    const target = id;
    // An earlier attempt for this order whose outcome is still unknown. Nothing but an authoritative result may end that doubt.
    const earlier = doubt.current || isUncertain(who, target);
    // Written before sending: if the page goes away mid-request, the doubt survives it.
    markUncertain(who, target);
    try {
      const next = await cancelOrder(target);
      if (next.status === "CANCELLED" || !earlier) clearUncertain(who, target);
      if (current.current !== id) return;
      const now = show(next);
      if (earlier && now.status !== "CANCELLED") {
        doubt.current = true;
        setUncertain(true);
        setAsking(false);
        return;
      }
      setAsking(false);
      doubt.current = false;
      setUncertain(false);
      setHeld(null);
      setNote(now.status === "CANCELLED" ? { kind: "cancelled", text: "Your order was cancelled." } : null);
      setFocusTick((n) => n + 1);
    } catch (raw) {
      const error = raw instanceof HttpError ? raw : new HttpError(0, null);
      // Only the server's own refusal (a coded error, or its rate limit) is an answer. An uncoded reply, a 2xx that isn't a cancellation or a 5xx proves nothing.
      const undecided = error.network || error.status >= 500 || error.status === 200 || (!error.code && !error.rateLimited);
      // A definite refusal means the request did not commit. A 401 is kept: the session ended, the request's fate is still unproven.
      // An earlier unresolved attempt is never cleared by this one's refusal: only the server's state (see `reconcile`) can settle it.
      if (!undecided && !error.unauthenticated && !earlier) clearUncertain(who, target);
      if (current.current !== id) return;
      if (error.unauthenticated) return void auth.sessionLost(error);
      if (error.status === 409 && error.code === "NOT_CANCELLABLE") {
        // The order moved on while the person was deciding. Show what it is now.
        setAsking(false);
        const fresh = await refresh();
        setNote({ kind: "moved-on", text: `This order can’t be cancelled any more.${fresh ? ` ${WHY[fresh.status] ?? ""}` : ""}` });
        setFocusTick((n) => n + 1);
      } else if (undecided || earlier) {
        // No usable answer: the order may well be cancelled. Nothing is claimed until the server is asked.
        doubt.current = true;
        setUncertain(true);
        setHeld(null);
        setAsking(false);
        setNote(null);
        setFocusTick((n) => n + 1);
        void refresh();
      } else {
        setDialogError(error.rateLimited ? "Too many requests. Wait a moment and try again." : "That didn’t work, and the order has not been changed.");
        void refresh();
      }
    } finally {
      busy.current = false;
      setCancelling(false);
    }
  }

  // The cart is reloaded in case this order was just placed from it.
  useEffect(() => void cart.reload(), []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="page order-page">
      <a className="back-link" href="#/orders">
        <span aria-hidden="true">←</span> All orders
      </a>
      {load.status === "loading" ? (
        <LoadingState label="Loading your order" count={2} />
      ) : load.status === "error" ? (
        <ErrorState
          title={load.error.status === 404 ? "We couldn’t find that order" : load.error.network ? "We couldn’t reach the server" : "We couldn’t load this order"}
          action={load.error.status === 404 ? undefined : { label: "Try again", onClick: () => setAttempt((n) => n + 1) }}
        >
          {load.error.status === 404 ? "It may not exist, or it may belong to another account." : "Nothing was changed. Try again."}
        </ErrorState>
      ) : (
        <>
          <header className="menu-head">
            <p className="kicker">Order</p>
            <h1 id="order-title" tabIndex={-1}>
              {load.order.restaurant.name}
            </h1>
            <p className="meta">
              <StatusBadge status={load.order.status} />
              <span>Placed {when(load.order.placedAt)}</span>
              <span>₹{load.order.total}</span>
              <span>
                Order ID <code className="order-id">{load.order.orderId}</code>
              </span>
            </p>
          </header>

          <p className="visually-hidden" role="status">
            {`${STATUS_LABEL[load.order.status]}. ${note?.text ?? ""}`}
          </p>
          {note && <p className="notice" aria-hidden="true">{note.text}</p>}
          {uncertain && (
            <div className="banner-box" role="alert">
              <p>
                <strong>We couldn’t confirm whether your order was cancelled.</strong> The request may or may not have reached the server, so the status below may be out of date. Cancelling again is not offered until we have checked.
                {held && ` The latest check still shows “${STATUS_LABEL[held]}”, but the request may still be completing, however long ago it was sent, so we are not treating it as failed. We’ll keep checking, and you can check again at any time.`}
              </p>
              <div className="head-actions">
                <button type="button" className="button" onClick={() => void refresh()}>
                  Check status
                </button>
              </div>
            </div>
          )}
          {stale && !uncertain && (
            <p className="banner-box" role="alert">
              We couldn’t refresh just now, so this is the last status we received{checked ? ` (${checked.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })})` : ""}.
            </p>
          )}

          <div className="cart-grid">
            <section className="panel" aria-labelledby="timeline-title">
              <h2 id="timeline-title">Progress</h2>
              <Timeline order={load.order} />
              <p className="field-hint">
                This is a simulated order: its status advances on a timer, and no real restaurant or rider is involved. The estimate of {load.order.etaMinutes} min was made when the order was placed.
              </p>
              <div className="head-actions">
                <button type="button" className="button button-quiet" onClick={() => void refresh()}>
                  Refresh status
                </button>
                {CANCELLABLE.has(load.order.status) && !uncertain && (
                  <button type="button" className="button button-quiet" disabled={cancelling} onClick={() => (setDialogError(""), setAsking(true))}>
                    Cancel order
                  </button>
                )}
              </div>
              {!CANCELLABLE.has(load.order.status) && !uncertain && <p className="field-hint">This order can’t be cancelled. {WHY[load.order.status]}</p>}
            </section>

            <aside className="panel summary" aria-labelledby="items-title">
              <h2 id="items-title">Items</h2>
              <ul className="review-lines">
                {load.order.items.map((item) => (
                  <li key={item.dishId}>
                    <span>
                      {item.quantity} × {item.name} <span className="field-hint">(₹{item.unitPrice} each)</span>
                    </span>
                    <span>₹{item.lineTotal}</span>
                  </li>
                ))}
              </ul>
              <p className="review-total">
                <span>Total</span>
                <span>₹{load.order.total}</span>
              </p>
              <dl className="facts">
                <div>
                  <dt>Delivering to</dt>
                  <dd>{load.order.address ?? "No address was saved with this order"}</dd>
                </div>
                <div>
                  <dt>Restaurant</dt>
                  <dd>
                    <a href={menuHref(load.order.restaurant.id)}>{load.order.restaurant.name}</a>
                  </dd>
                </div>
              </dl>
            </aside>
          </div>

          {asking && (
            <ConfirmDialog title="Cancel this order?" confirmLabel="Cancel order" cancelLabel="Keep order" busy={cancelling} error={dialogError} onConfirm={() => void cancel()} onCancel={() => setAsking(false)}>
              <p>
                {load.order.restaurant.name}, ₹{load.order.total}. The server decides whether it can still be cancelled; if the order has moved on, you will be told.
              </p>
            </ConfirmDialog>
          )}
        </>
      )}
    </div>
  );
}
