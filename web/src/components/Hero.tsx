import { useState, type FormEvent } from "react";
import { useCart } from "../cart/CartContext";
import { navigate } from "../router";
import { SparkIcon } from "./Icons";

/** Read once by the Genie page, which puts it in the message box. Nothing is sent from here. */
export const GENIE_DRAFT_KEY = "twiggy-genie-draft";

const CHIPS = ["Under ₹300", "Pure veg", "No peanuts"];

export function Hero() {
  const [text, setText] = useState("");
  const cart = useCart();
  const ask = (event: FormEvent) => {
    event.preventDefault();
    const query = text.trim();
    try {
      if (query) sessionStorage.setItem(GENIE_DRAFT_KEY, query);
    } catch {
      /* Without storage the page simply opens empty. */
    }
    navigate({ name: "genie" });
  };
  const add = (chip: string) => setText((t) => (t.includes(chip) ? t : `${t.trim()} ${chip}`.trim()));

  return (
    <section className="hero" aria-labelledby="hero-title">
      <div className="hero-copy">
        <p className="eyebrow">AI food concierge</p>
        <h1 id="hero-title">A table full of choices, one simple ask.</h1>
        <p className="hero-sub">Tell Genie what you’re in the mood for. It finds the dishes, fills your cart and always asks before it orders.</p>
        <form className="ask-bar" onSubmit={ask} role="search" aria-label="Ask Genie">
          <label className="visually-hidden" htmlFor="hero-ask">
            Ask Genie what you want to eat
          </label>
          <input id="hero-ask" value={text} onChange={(e) => setText(e.target.value)} placeholder="Find a spicy vegetarian dinner under ₹400" autoComplete="off" />
          <button type="submit" className="button">
            <SparkIcon /> Ask Genie
          </button>
        </form>
        <ul className="hero-chips" aria-label="Add to your question">
          {CHIPS.map((chip) => (
            <li key={chip}>
              <button type="button" className="chip" onClick={() => add(chip)}>
                {chip}
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="hero-visual">
        <div className="arch" aria-hidden="true">
          <svg viewBox="0 0 120 120" focusable="false">
            <circle cx="60" cy="60" r="38" fill="none" stroke="#c6a15b" strokeWidth="1.2" />
            <circle cx="60" cy="60" r="28" fill="none" stroke="#c6a15b" strokeWidth="0.8" opacity="0.6" />
            <path d="M60 28 92 60 60 92 28 60Z" fill="none" stroke="#c6a15b" strokeWidth="1" />
          </svg>
        </div>
        {cart.state.status === "ready" && cart.state.cart.items.length > 0 ? (
          <aside className="hero-card" aria-label="Your cart">
            <p className="eyebrow">Your cart{cart.state.cart.restaurant ? ` · ${cart.state.cart.restaurant.name}` : ""}</p>
            <ul>
              {cart.state.cart.items.map((item) => (
                <li key={item.dishId}>
                  <span>
                    {item.quantity} × {item.name}
                  </span>
                  <span>₹{item.lineTotal}</span>
                </li>
              ))}
            </ul>
            <p className="hero-total">
              <span>Total</span>
              <strong>₹{cart.state.cart.total}</strong>
            </p>
            <a className="button" href="#/cart">
              View cart
            </a>
          </aside>
        ) : (
          <aside className="hero-card" aria-label="How Genie works">
            <p className="eyebrow">How Genie works</p>
            <ol>
              <li>Tell Genie what you want.</li>
              <li>It searches real menus and suggests dishes.</li>
              <li>You confirm every cart change and every order.</li>
            </ol>
          </aside>
        )}
      </div>
    </section>
  );
}

/** Genie and outside AI assistants use the same tools. */
export function HowItWorks() {
  return (
    <section className="how" aria-labelledby="how-title">
      <h2 id="how-title" className="section-title">
        How it works
      </h2>
      <p className="section-note">
        Genie and external AI assistants order through the same 8 MCP tools at <code>/mcp</code>, so every route follows the same safety checks.
      </p>
    </section>
  );
}
