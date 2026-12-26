import { useState, type FormEvent } from "react";
import { useCart } from "../cart/CartContext";
import { navigate } from "../router";
import type { PhotoId } from "../food/photos";
import { FoodImage } from "./FoodImage";
import { SparkIcon } from "./Icons";

const COLLAGE: [PhotoId, string][] = [
  ["dosa", "Dosa"],
  ["paneer-tikka", "Paneer tikka"],
  ["gulab-jamun", "Gulab jamun"],
];

const TOOL_NAMES = ["search_restaurants", "get_menu", "view_cart", "add_to_cart", "preview_order", "place_order", "track_order", "cancel_order"];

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
        <ul className="trust" aria-label="What Genie guarantees">
          <li>8 MCP tools</li>
          <li>Allergen and budget guardrails</li>
          <li>Confirmation before every order</li>
        </ul>
      </div>

      <div className="hero-visual">
        <div className="arch">
          <svg className="arch-pattern" aria-hidden="true" focusable="false">
            <defs>
              <pattern id="arch-diamonds" width="28" height="28" patternUnits="userSpaceOnUse">
                <path d="M14 3 25 14 14 25 3 14Z" fill="none" stroke="#b07d45" strokeWidth="1" opacity="0.4" />
              </pattern>
            </defs>
            <rect width="100%" height="100%" fill="url(#arch-diamonds)" />
          </svg>
          {/* Pictures of the dishes they are named after, nothing more: each is labelled with its own dish. */}
          <ul className="collage" aria-label="Dishes">
            {COLLAGE.map(([photo, name]) => (
              <li key={photo} className={`tile tile-${photo}`}>
                <figure>
                  <FoodImage photo={photo} sizes="(min-width: 900px) 18rem, 40vw" />
                  <figcaption>{name}</figcaption>
                </figure>
              </li>
            ))}
          </ul>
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
      <ol className="how-steps">
        <li>
          <span className="step-no" aria-hidden="true">1</span>
          <h3>Ask</h3>
          <p>Say what you want, in your own words.</p>
        </li>
        <li>
          <span className="step-no" aria-hidden="true">2</span>
          <h3>Review</h3>
          <p>Genie searches real menus and shows each step. Your food settings and budget are always applied.</p>
        </li>
        <li>
          <span className="step-no" aria-hidden="true">3</span>
          <h3>Confirm</h3>
          <p>Nothing is ordered until you press the button on the approval card.</p>
        </li>
      </ol>
      <div className="mcp-strip">
        <p>
          Same 8 tools at <code>/mcp</code> for any AI assistant.
        </p>
        <ul aria-label="The 8 MCP tools">
          {TOOL_NAMES.map((name) => (
            <li key={name}>
              <code>{name}</code>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
