import { SetupPrompt } from "../profile/SetupPrompt";
import { useEffect, useState } from "react";
import { signature, type Cart, type CartLine } from "../api/cart";
import type { HttpError } from "../api/http";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { EmptyState, ErrorState, LoadingState } from "../components/States";
import { menuHref } from "../router";
import { useCart } from "./CartContext";
import { CartReview } from "./CartReview";
import { FIX_IN_PROFILE, refusalText, REFUSALS } from "./messages";

type Review = { kind: "clear" } | { kind: "remove"; dishId: string };
type Open = { review: Review; reviewed: string; stale: string; error: string };

const failure = (error: HttpError): string =>
  error.network
    ? "We couldn’t reach the server. Nothing was changed."
    : error.rateLimited
      ? `Too many requests. Wait ${error.retryAfterSeconds ? `about ${error.retryAfterSeconds} seconds` : "a moment"} and try again.`
      : error.unauthenticated
        ? "Your session has expired."
        : refusalText(error.code);

function Line({ line, busy, disabled, onMore, onLess, onRemove }: { line: CartLine; busy: boolean; disabled: boolean; onMore: () => void; onLess: () => void; onRemove: () => void }) {
  return (
    <li className="cart-line" aria-busy={busy}>
      <div className="cart-line-main">
        <h3>{line.name}</h3>
        <p className="meta">
          <span>₹{line.unitPrice} each</span>
        </p>
      </div>
      <div className="stepper" role="group" aria-label={`Quantity of ${line.name}`}>
        <button type="button" aria-label={`Decrease quantity of ${line.name}`} disabled={busy || disabled || line.quantity <= 1} onClick={onLess}>
          −
        </button>
        <span aria-live="polite" aria-atomic="true">
          <span className="visually-hidden">Quantity </span>
          {line.quantity}
        </span>
        <button type="button" aria-label={`Increase quantity of ${line.name}`} disabled={busy || disabled} onClick={onMore}>
          +
        </button>
      </div>
      <p className="line-total">₹{line.lineTotal}</p>
      <button type="button" className="link-button" disabled={busy || disabled} onClick={onRemove} aria-label={`Remove ${line.name} from cart`}>
        Remove
      </button>
    </li>
  );
}

function Summary({ cart }: { cart: Cart }) {
  const effective = cart.effective;
  const temp = cart.temporary;
  return (
    <aside className="panel summary" aria-labelledby="summary-title">
      <h2 id="summary-title">Summary</h2>
      <p className="review-total">
        <span>Total</span>
        <span>₹{cart.total}</span>
      </p>
      {cart.budget !== null && <p className="field-hint">Budget in force: ₹{cart.budget}</p>}
      {cart.etaMinutes !== null && <p className="field-hint">Estimated delivery about {cart.etaMinutes} min (the server’s estimate).</p>}
      <a className="button wide" href="#/checkout">
        Review and checkout
      </a>

      <h3 className="summary-sub">In force on this cart</h3>
      <dl className="facts">
        <div>
          <dt>Diet</dt>
          <dd>{effective.diet ?? "No restriction"}</dd>
        </div>
        <div>
          <dt>Avoiding</dt>
          <dd>{effective.allergens.length ? effective.allergens.map((a) => a.replaceAll("_", " ")).join(", ") : "Nothing listed"}</dd>
        </div>
        <div>
          <dt>Budget cap</dt>
          <dd>{effective.maxTotal === null ? "None" : `₹${effective.maxTotal}`}</dd>
        </div>
      </dl>
      {(temp.diets.length > 0 || temp.allergens.length > 0 || temp.maxTotal !== null) && (
        <p className="field-hint">
          This cart holds its own limits too: {[...temp.diets.map((d) => `diet ${d}`), ...temp.allergens.map((a) => `avoid ${a.replaceAll("_", " ")}`), ...(temp.maxTotal !== null ? [`cap ₹${temp.maxTotal}`] : [])].join(", ")}.
        </p>
      )}
      <p className="field-hint">
        The stricter of your <a href="#/profile">profile</a>, this cart and your <a href="#/safety">safety settings</a> applies.
      </p>
    </aside>
  );
}

/** The signed-in visitor's cart: every figure and every refusal comes from the server. */
export function CartPage() {
  const cart = useCart();
  const { state } = cart;
  const [open, setOpen] = useState<Open | null>(null);
  const [status, setStatus] = useState("");
  const [problem, setProblem] = useState("");
  const [working, setWorking] = useState(false);
  useEffect(() => document.getElementById("cart-title")?.focus({ preventScroll: true }), []);

  async function change(line: CartLine, run: () => ReturnType<typeof cart.add>, done: string) {
    setProblem("");
    setStatus("");
    const result = await run();
    if (result.ok) setStatus(done);
    else setProblem(`${line.name}: ${failure(result.error)}`);
  }

  const lineOf = (id: string) => (state.status === "ready" ? state.cart.items.find((l) => l.dishId === id) : undefined);

  function ask(review: Review) {
    if (state.status !== "ready") return;
    setOpen({ review, reviewed: signature(state.cart), stale: "", error: "" });
  }

  async function confirm() {
    if (!open) return;
    setWorking(true);
    try {
      // The server is asked again first: what was reviewed must still be what is in the cart.
      const fresh = await cart.reload();
      if (!fresh.ok) return setOpen({ ...open, error: failure(fresh.error) });
      const gone = open.review.kind === "remove" && !fresh.cart.items.some((l) => l.dishId === (open.review as { dishId: string }).dishId);
      if (gone) {
        setOpen(null);
        return setStatus("That item was already gone from your cart.");
      }
      if (signature(fresh.cart) !== open.reviewed) {
        return setOpen({ ...open, reviewed: signature(fresh.cart), stale: "Your cart changed since you opened this. Review it again before confirming.", error: "" });
      }
      if (open.review.kind === "clear") {
        const result = await cart.clear();
        if (!result.ok) return setOpen({ ...open, error: failure(result.error) });
        setOpen(null);
        setStatus("Your cart is empty.");
      } else {
        const name = lineOf(open.review.dishId)?.name ?? "The item";
        const result = await cart.remove(open.review.dishId);
        if (!result.ok) return setOpen({ ...open, error: failure(result.error) });
        setOpen(null);
        setStatus(`${name} was removed from your cart.`);
      }
    } finally {
      setWorking(false);
    }
  }

  const ready = state.status === "ready" ? state.cart : null;
  const removing = open?.review.kind === "remove" ? lineOf(open.review.dishId) : undefined;

  return (
    <div className="page cart-page">
      <SetupPrompt />
      <header className="menu-head">
        <p className="kicker">Your order</p>
        <h1 id="cart-title" tabIndex={-1}>
          Cart
        </h1>
        {ready?.restaurant && (
          <p className="meta">
            <a href={menuHref(ready.restaurant.id)}>{ready.restaurant.name}</a>
            <span className={`open-state-text ${ready.restaurant.isOpen ? "is-open" : "is-closed"}`}>{ready.restaurant.isOpen ? "Open for orders" : "Closed"}</span>
          </p>
        )}
      </header>

      <p className="visually-hidden" role="status">
        {status}
      </p>
      {status && <p className="notice" aria-hidden="true">{status}</p>}
      {problem && (
        <p className="form-alert" role="alert">
          {problem}
        </p>
      )}
      {cart.priceChanges.length > 0 && (
        <div className="banner-box" role="status">
          <p>
            <strong>Prices changed.</strong> The restaurant’s prices have changed since you last looked:
          </p>
          <ul>
            {cart.priceChanges.map((change, index) => (
              <li key={index}>
                {change.name}: ₹{change.from} → ₹{change.to}
              </li>
            ))}
          </ul>
          <button type="button" className="link-button" onClick={cart.dismissPriceChanges}>
            Dismiss
          </button>
        </div>
      )}

      {state.status === "idle" || state.status === "loading" ? (
        <LoadingState label="Loading your cart" count={3} />
      ) : state.status === "error" ? (
        <ErrorState
          title={state.error.rateLimited ? "Too many requests" : state.error.network ? "We couldn’t reach the server" : "We couldn’t load your cart"}
          action={{ label: "Try again", onClick: () => void cart.reload() }}
        >
          {state.error.rateLimited ? "Wait a moment, then try again." : "Your cart on the server hasn’t changed. Try again."}
        </ErrorState>
      ) : state.cart.items.length === 0 ? (
        <EmptyState title="Your cart is empty">
          Find a dish on a <a href="#/">restaurant’s menu</a> and add it here.
        </EmptyState>
      ) : (
        <div className="cart-grid">
          <section aria-labelledby="items-title">
            <h2 id="items-title" className="section-title">
              Items
            </h2>
            {state.cart.warnings.length > 0 && (
              <div className="banner-box" role="status">
                <p>
                  <strong>Before you could order:</strong>
                </p>
                <ul>
                  {state.cart.warnings.map((w, i) => (
                    <li key={i}>
                      {REFUSALS[w.code] ?? "Something about this cart needs attention."}
                      {w.dishId && lineOf(w.dishId) ? ` (${lineOf(w.dishId)!.name})` : ""}
                      {FIX_IN_PROFILE.has(w.code) && (
                        <>
                          {" "}
                          <a href="#/profile">Open profile</a>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <ul className="cart-lines">
              {state.cart.items.map((line) => (
                <Line
                  key={line.dishId}
                  line={line}
                  busy={cart.busy.has(line.dishId)}
                  disabled={cart.clearing}
                  onMore={() => change(line, () => cart.add(line.dishId), `${line.name} increased.`)}
                  onLess={() => change(line, () => cart.setQuantity(line.dishId, line.quantity - 1), `${line.name} reduced.`)}
                  onRemove={() => ask({ kind: "remove", dishId: line.dishId })}
                />
              ))}
            </ul>
            <button type="button" className="button button-quiet" disabled={cart.clearing} onClick={() => ask({ kind: "clear" })}>
              Clear cart
            </button>
          </section>
          <Summary cart={state.cart} />
        </div>
      )}

      {open && ready && (
        <ConfirmDialog
          title={open.review.kind === "clear" ? "Clear your whole cart?" : "Remove this item?"}
          confirmLabel={open.review.kind === "clear" ? "Clear cart" : "Remove item"}
          busy={working}
          stale={open.stale}
          error={open.error}
          onConfirm={() => void confirm()}
          onCancel={() => setOpen(null)}
        >
          {open.review.kind === "clear" ? (
            <>
              <p>These items will be taken out of your cart:</p>
              <CartReview cart={ready} showLimits />
            </>
          ) : removing ? (
            <p>
              {removing.quantity} × {removing.name} (₹{removing.lineTotal}) will be taken out of your cart. Your total will change.
            </p>
          ) : (
            <p>That item is no longer in your cart.</p>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
