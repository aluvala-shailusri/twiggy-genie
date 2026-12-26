import { useState } from "react";
import { useCart } from "../cart/CartContext";
import { CartIcon } from "../components/Icons";

/** The cart as the server last reported it, beside the conversation. Read only: changes go through Genie or the cart page. */
export function ChatCart() {
  const { state, count } = useCart();
  const [open, setOpen] = useState(false);
  const cart = state.status === "ready" ? state.cart : null;

  return (
    <aside className={`chat-cart${open ? " is-open" : ""}`} aria-label="Your cart">
      <button type="button" className="chat-cart-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <CartIcon />
        <span>Your cart{count ? ` · ${count}` : ""}</span>
        {cart && cart.items.length > 0 && <strong>₹{cart.total}</strong>}
      </button>
      <div className="chat-cart-body">
        <h2>Your cart</h2>
        {state.status === "loading" && <p className="meta" role="status">Loading…</p>}
        {state.status === "error" && <p className="meta" role="alert">Couldn’t load your cart.</p>}
        {cart && cart.items.length === 0 && <p className="meta">Nothing in your cart yet.</p>}
        {cart && cart.items.length > 0 && (
          <>
            {cart.restaurant && <p className="meta">{cart.restaurant.name}</p>}
            <ul className="chat-lines">
              {cart.items.map((item) => (
                <li key={item.dishId}>
                  <span>
                    {item.quantity} × {item.name}
                  </span>
                  <span>₹{item.lineTotal}</span>
                </li>
              ))}
            </ul>
            <p className="chat-cart-total">
              <span>Total</span>
              <strong>₹{cart.total}</strong>
            </p>
            {cart.etaMinutes !== null && <p className="meta">About {cart.etaMinutes} min</p>}
            <a className="button button-quiet" href="#/cart">
              Open cart
            </a>
          </>
        )}
      </div>
    </aside>
  );
}
