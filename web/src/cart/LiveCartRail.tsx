import { useState } from "react";
import { useAuth } from "../auth/AuthContext";
import { MCP_TOOLS, toolLabel } from "../chat/toolLabels";
import { FoodImage } from "../components/FoodImage";
import { BoltIcon, CartIcon, CheckIcon, CloseIcon, MinusIcon, PlusIcon, TrashIcon, ArrowIcon } from "../components/Icons";
import { photoForDish } from "../food/dishPhoto";
import { useCart } from "./CartContext";
import { refusalText } from "./messages";

export interface ActivityTool {
  key: number;
  tool: string;
  state: "running" | "ok" | "failed";
}

/**
 * The right-hand rail: the cart exactly as the server last reported it, and what Genie's tools are doing.
 * Every figure is the server's. Nothing here adds up, discounts or estimates.
 */
export function LiveCartRail({ tools = [] }: { tools?: ActivityTool[] }) {
  const [open, setOpen] = useState(false);
  const { count, state } = useCart();
  const total = state.status === "ready" && state.cart.items.length > 0 ? state.cart.total : null;
  return (
    <aside className={`rail${open ? " is-open" : ""}`} aria-label="Cart and activity">
      <button type="button" className="rail-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <CartIcon />
        <span>Live cart{count ? ` · ${count}` : ""}</span>
        {total !== null && <strong>₹{total}</strong>}
      </button>
      <div className="rail-body">
        <CartCard />
        <ActivityCard tools={tools} />
      </div>
    </aside>
  );
}

function CartCard() {
  const auth = useAuth();
  const cart = useCart();
  const [problem, setProblem] = useState("");
  const { state } = cart;
  const data = state.status === "ready" ? state.cart : null;
  const cap = data ? (data.effective.maxTotal ?? data.budget) : null;

  async function change(dishId: string, quantity: number) {
    setProblem("");
    const result = quantity < 1 ? await cart.remove(dishId) : await cart.setQuantity(dishId, quantity);
    if (!result.ok) setProblem(result.error.network ? "We couldn’t reach the server. Nothing was changed." : refusalText(result.error.code));
  }

  return (
    <section className="rail-card live-cart" aria-label="Your cart">
      <header className="rail-head">
        <h2>
          <CartIcon />
          Live Cart
        </h2>
        {data && data.items.length > 0 && data.restaurant && <p className="rail-sub">{data.restaurant.name}</p>}
      </header>

      {auth.status !== "authenticated" ? (
        <p className="rail-empty">
          <a href="#/signin">Sign in to see and fill your cart</a>.
        </p>
      ) : state.status === "loading" || state.status === "idle" ? (
        <p className="rail-empty" role="status">
          Loading your cart…
        </p>
      ) : state.status === "error" ? (
        <p className="rail-empty" role="alert">
          Couldn’t load your cart.
        </p>
      ) : data && data.items.length === 0 ? (
        <p className="rail-empty">Nothing in your cart yet. Ask Genie, or press Add to Cart on a dish.</p>
      ) : data ? (
        <>
          <ul className="rail-lines">
            {data.items.map((item) => {
              const photo = photoForDish(item.name, item.dishId);
              const busy = cart.busy.has(item.dishId);
              return (
                <li key={item.dishId}>
                  <span className="rail-thumb">
                    <FoodImage photo={photo} label={item.name} decorative sizes="64px" />
                  </span>
                  <div className="rail-line-body">
                    <p className="rail-line-name">{item.name}</p>
                    <p className="rail-line-price">₹{item.lineTotal}</p>
                    <div className="rail-stepper">
                      <button type="button" aria-label={`One less ${item.name}`} disabled={busy} onClick={() => void change(item.dishId, item.quantity - 1)}>
                        <MinusIcon />
                      </button>
                      <span aria-label={`Quantity ${item.quantity}`}>{item.quantity}</span>
                      <button type="button" aria-label={`One more ${item.name}`} disabled={busy} onClick={() => void change(item.dishId, item.quantity + 1)}>
                        <PlusIcon />
                      </button>
                      <button type="button" className="stepper-remove" aria-label={`Remove ${item.name}`} disabled={busy} onClick={() => void change(item.dishId, 0)}>
                        <TrashIcon />
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          {problem && (
            <p className="form-alert" role="alert">
              {problem}
            </p>
          )}

          {cap !== null && (
            <div className="budget">
              <p className="budget-head">
                <strong>Budget Tracker</strong>
                <span>
                  ₹{data.total} / ₹{cap}
                </span>
              </p>
              <div className="budget-bar" role="img" aria-label={`₹${data.total} of ₹${cap}`}>
                <span className={data.total > cap ? "is-over" : ""} style={{ width: `${cap > 0 ? Math.min(100, (data.total / cap) * 100) : 100}%` }} />
              </div>
              <p className="budget-left">{data.total > cap ? `₹${data.total - cap} over` : `₹${cap - data.total} left`}</p>
            </div>
          )}

          <p className="rail-total">
            <span>Total</span>
            <strong>₹{data.total}</strong>
          </p>
          {data.etaMinutes !== null && <p className="rail-eta">About {data.etaMinutes} min</p>}
          <a className="button wide" href="#/checkout">
            Review Order <ArrowIcon />
          </a>
        </>
      ) : null}
    </section>
  );
}

/** Only what Genie's tools have really done this turn. With nothing yet, the eight tools are listed as they are. */
function ActivityCard({ tools }: { tools: ActivityTool[] }) {
  const running = tools.some((t) => t.state === "running");
  return (
    <section className="rail-card activity" aria-label="MCP activity">
      <header className="rail-head">
        <h2>
          <BoltIcon />
          MCP Activity
        </h2>
        <p className={`live-pill${running ? " is-live" : ""}`}>
          <span className="live-dot" aria-hidden="true" />
          {running ? "Live" : "Idle"}
        </p>
      </header>
      {tools.length > 0 ? (
        <ul className="activity-list">
          {tools.map((t) => (
            <li key={t.key} data-state={t.state}>
              <span className="activity-mark" aria-hidden="true">
                {t.state === "ok" ? <CheckIcon /> : t.state === "failed" ? <CloseIcon /> : null}
              </span>
              <p>
                <code>{t.tool}</code>
                <span>
                  {toolLabel(t.tool)}
                  {t.state === "running" ? "…" : t.state === "failed" ? " (didn’t work)" : ""}
                </span>
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <>
          <ul className="tool-names" aria-label="The 8 tools at /mcp">
            {MCP_TOOLS.map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
          <p className="ready-pill">Ready for your confirmation</p>
        </>
      )}
    </section>
  );
}
