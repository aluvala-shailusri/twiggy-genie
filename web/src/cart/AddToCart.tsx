import { useState } from "react";
import { signature } from "../api/cart";
import type { HttpError } from "../api/http";
import { useAuth } from "../auth/AuthContext";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { CartIcon } from "../components/Icons";
import type { Dish } from "../food/types";
import { navigate, type Route } from "../router";
import { useCart } from "./CartContext";
import { CartReview } from "./CartReview";
import { blockedReason } from "../food/eligibility";
import { FIX_IN_PROFILE, refusalText } from "./messages";

const NEEDS_REPLACE = new Set(["DIFFERENT_RESTAURANT", "CART_STALE"]);

/** Adds one of a dish to the signed-in visitor's cart, and says what the server answered. */
export function AddToCart({ dish, restaurantName, restaurantOpen, route, onClose, variant = "full" }: { dish: Dish; restaurantName: string; restaurantOpen?: boolean; route: Route; onClose: () => void; variant?: "full" | "card" }) {
  const auth = useAuth();
  const cart = useCart();
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string; code?: string | null } | null>(null);
  const [replace, setReplace] = useState<{ reviewed: string; stale: string; error: string } | null>(null);
  const [working, setWorking] = useState(false);

  if (auth.status !== "authenticated") {
    return (
      <p className={variant === "card" ? "card-add-signin" : "modal-note"}>
        <a
          href="#/signin"
          onClick={(event) => {
            event.preventDefault();
            auth.returnTo.current = route;
            onClose();
            navigate({ name: "signin" });
          }}
        >
          {variant === "card" ? "Sign in to add" : "Sign in to add this to your cart"}
        </a>
      </p>
    );
  }

  const inCart = cart.state.status === "ready" ? cart.state.cart.items.find((line) => line.dishId === dish.id)?.quantity : undefined;
  const pending = cart.busy.has(dish.id);

  const describe = (error: HttpError) =>
    error.network
      ? "We couldn’t reach the server. Nothing was added."
      : error.rateLimited
        ? `Too many requests. Wait ${error.retryAfterSeconds ? `about ${error.retryAfterSeconds} seconds` : "a moment"} and try again.`
        : error.unauthenticated
          ? "Your session has expired. Sign in again to add this."
          : refusalText(error.code);

  async function add() {
    setMessage(null);
    const result = await cart.add(dish.id);
    if (result.ok) return setMessage({ kind: "ok", text: "Added to your cart." });
    if (result.error.code && NEEDS_REPLACE.has(result.error.code)) {
      // The cart is looked at again, and what the person is shown is that, not what was on screen before.
      const fresh = await cart.reload();
      if (fresh.ok) return setReplace({ reviewed: signature(fresh.cart), stale: "", error: "" });
    }
    setMessage({ kind: "error", text: describe(result.error), code: result.error.code });
  }

  async function replaceCart() {
    if (!replace) return;
    setWorking(true);
    try {
      const fresh = await cart.reload();
      if (!fresh.ok) return setReplace({ ...replace, error: describe(fresh.error) });
      if (signature(fresh.cart) !== replace.reviewed) {
        return setReplace({ reviewed: signature(fresh.cart), stale: "Your cart changed since you opened this. Review it again before confirming.", error: "" });
      }
      const result = await cart.add(dish.id, true);
      if (!result.ok) return setReplace({ ...replace, error: describe(result.error) });
      setReplace(null);
      setMessage({ kind: "ok", text: "Your cart now holds only this dish." });
    } finally {
      setWorking(false);
    }
  }

  const current = cart.state.status === "ready" ? cart.state.cart : null;
  const card = variant === "card";
  // Told in advance, from what the server reports in force. The server still decides on every add.
  const blocked = blockedReason(dish, restaurantOpen, current ? current.effective : null);
  if (blocked) {
    return (
      <div className={card ? "add-to-cart is-card" : "add-to-cart"}>
        <button type="button" className="button" disabled aria-describedby={`why-${dish.id}`}>
          {card && <CartIcon />}
          Can’t add
        </button>
        <p id={`why-${dish.id}`} className="field-hint">
          {refusalText(blocked)}
        </p>
      </div>
    );
  }
  return (
    <div className={card ? "add-to-cart is-card" : "add-to-cart"}>
      {!card && inCart !== undefined && <p className="field-hint">In your cart: {inCart}</p>}
      <div className="add-row">
        <button type="button" className="button" disabled={pending} onClick={() => void add()}>
          {card && <CartIcon />}
          {pending ? "Adding…" : card ? (inCart ? `Add to Cart (${inCart} in cart)` : "Add to Cart") : inCart ? "Add one more" : "Add to cart"}
        </button>
        {!card && (
          <a className="button button-quiet" href="#/cart" onClick={onClose}>
            View cart
          </a>
        )}
      </div>
      <p role="status" className="save-status">
        {message?.kind === "ok" ? message.text : ""}
      </p>
      {message?.kind === "error" && (
        <p className="form-alert" role="alert">
          {message.text}
          {message.code && FIX_IN_PROFILE.has(message.code) && (
            <>
              {" "}
              <a href="#/profile" onClick={onClose}>
                Open profile
              </a>
            </>
          )}
        </p>
      )}

      {replace && current && (
        <ConfirmDialog
          title="Replace your cart?"
          confirmLabel="Replace cart"
          busy={working}
          stale={replace.stale}
          error={replace.error}
          onConfirm={() => void replaceCart()}
          onCancel={() => setReplace(null)}
        >
          <p>
            Your cart has dishes from {current.restaurant?.name ?? "another restaurant"}. Adding {dish.name} from {restaurantName} means starting over: everything below will be removed.
          </p>
          <CartReview cart={current} showLimits />
        </ConfirmDialog>
      )}
    </div>
  );
}
