import { useState, type FormEvent } from "react";
import { navigate } from "../router";
import { MCP_TOOLS } from "../chat/toolLabels";
import { Mascot } from "./Brand";
import { SendIcon, SparkIcon } from "./Icons";

/** Read once by the Genie page, which sends it once as a new conversation. */
export const GENIE_DRAFT_KEY = "twiggy-genie-draft";

/** Each chip asks Genie the question beside it. */
const CHIPS: [label: string, question: string][] = [
  ["Healthy lunch options", "Show me healthy lunch options"],
  ["South Indian food", "Show me South Indian food"],
  ["Food under ₹300", "Show me food under ₹300"],
  ["No peanuts", "Show me dishes without peanuts"],
];

export function Hero() {
  const [text, setText] = useState("");
  /** The question is sent once by the Genie page. Any order still goes through its confirmation. */
  const open = (query: string) => {
    try {
      if (query) sessionStorage.setItem(GENIE_DRAFT_KEY, query);
    } catch {
      /* Without storage the Genie page just opens. */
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
      <div className="hero-top">
        <div className="hero-copy">
          <h1 id="hero-title">
            Good food. <em>Zero friction.</em>
          </h1>
          <p className="hero-sub">Your AI food assistant for smarter, faster ordering.</p>
        </div>
        <div className="hero-art" aria-hidden="false">
          <Mascot />
        </div>
      </div>
      <form className="ask-bar" onSubmit={ask} role="search" aria-label="Ask Genie">
        <SparkIcon />
        <label className="visually-hidden" htmlFor="hero-ask">
          Ask Genie what you want to eat
        </label>
        <input id="hero-ask" value={text} onChange={(e) => setText(e.target.value)} placeholder="Spicy vegetarian food under ₹300, no peanuts..." autoComplete="off" />
        <button type="submit" className="send" aria-label="Ask Genie">
          <SendIcon />
        </button>
      </form>
      <ul className="hero-chips" aria-label="Ask Genie with a suggestion">
        {CHIPS.map(([label, question]) => (
          <li key={label}>
            <button type="button" className="chip" onClick={() => chip(label, question)}>
              <SparkIcon />
              {label}
            </button>
          </li>
        ))}
      </ul>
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
          {MCP_TOOLS.map((name) => (
            <li key={name}>
              <code>{name}</code>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
