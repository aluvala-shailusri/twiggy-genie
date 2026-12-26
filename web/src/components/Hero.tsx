import { useState, type FormEvent } from "react";
import { useCart } from "../cart/CartContext";
import { navigate } from "../router";
import { SparkIcon } from "./Icons";

/** Read once by the Genie page, which puts it in the message box. Nothing is sent from here. */
export const GENIE_DRAFT_KEY = "twiggy-genie-draft";

/** What each chip asks when pressed on its own. */
/** The same words Genie shows while it works. */
const STEPS = ["Searching restaurants", "Reading the menu", "Updating your cart", "Preparing your order"];

const CHIPS: [label: string, question: string][] = [
  ["Under ₹300", "Show me dishes under ₹300"],
  ["Pure veg", "Show me pure vegetarian dishes"],
  ["No peanuts", "Show me dishes without peanuts"],
];

export function Hero() {
  const [text, setText] = useState("");
  const cart = useCart();
  /** The question is sent once by the Genie page. Any order still goes through its confirmation. */
  const open = (query: string) => {
    try {
      if (query) sessionStorage.setItem(GENIE_DRAFT_KEY, query);
    } catch {
      /* Without storage the page simply opens empty. */
    }
    navigate({ name: "genie" });
  };
  const ask = (event: FormEvent) => {
    event.preventDefault();
    open(text.trim());
  };
  const chip = (label: string, question: string) => open(text.trim() ? `${text.trim()} ${label}` : question);

  return (
    <section className="hero" aria-labelledby="hero-title">
      <div className="hero-copy">
        <p className="eyebrow">AI concierge for every meal</p>
        <h1 id="hero-title">Dining, beautifully decided</h1>
        <p className="hero-sub">Tell Genie what you’re in the mood for. It searches real menus, fills your cart and always asks before it orders.</p>
        <form className="ask-bar" onSubmit={ask} role="search" aria-label="Ask Genie">
          <label className="visually-hidden" htmlFor="hero-ask">
            Ask Genie what you want to eat
          </label>
          <input id="hero-ask" value={text} onChange={(e) => setText(e.target.value)} placeholder="Find a spicy vegetarian dinner under ₹400" autoComplete="off" />
          <button type="submit" className="button">
            <SparkIcon /> Ask Genie
          </button>
        </form>
        <ul className="hero-chips" aria-label="Ask Genie with a filter">
          {CHIPS.map(([label, question]) => (
            <li key={label}>
              <button type="button" className="chip" onClick={() => chip(label, question)}>
                {label}
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="hero-visual">
        <div className="arch" aria-hidden="true">
          <svg className="arch-pattern" focusable="false">
            <defs>
              <pattern id="arch-diamonds" width="28" height="28" patternUnits="userSpaceOnUse">
                <path d="M14 3 25 14 14 25 3 14Z" fill="none" stroke="#b07d45" strokeWidth="1" opacity="0.4" />
              </pattern>
            </defs>
            <rect width="100%" height="100%" fill="url(#arch-diamonds)" />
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
              <li>You watch each step it takes:</li>
            </ol>
            <ul className="tool-steps" aria-label="Steps Genie shows while it works">
              {STEPS.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ul>
            <p className="hero-note">You confirm every cart change and every order.</p>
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
