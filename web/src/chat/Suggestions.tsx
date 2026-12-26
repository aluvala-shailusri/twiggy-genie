import { useState } from "react";
import type { Suggestion } from "../api/chat";
import { refusalText } from "../cart/messages";
import { useCart } from "../cart/CartContext";
import { VegMark } from "../components/Badges";
import { FoodImage } from "../components/FoodImage";
import { photoForDish } from "../food/dishPhoto";
import { menuHref } from "../router";

type State = "idle" | "adding" | "added" | string;

/**
 * Dishes Genie listed, with the two things a person can do next. "Add to cart" is the same authorized cart
 * request as on a menu: the server judges diet, allergens, budget and the one-restaurant rule, and a card only
 * says "Added" once the server's cart says so.
 */
export function SuggestionCards({ items }: { items: Suggestion[] }) {
  const cart = useCart();
  const [state, setState] = useState<Record<string, State>>({});

  const add = async (item: Suggestion) => {
    setState((s) => ({ ...s, [item.dishId]: "adding" }));
    const outcome = await cart.add(item.dishId);
    setState((s) => ({ ...s, [item.dishId]: outcome.ok ? "added" : refusalText(outcome.error.code) }));
  };

  return (
    <ul className="suggest-cards" aria-label="Dishes Genie found">
      {items.map((item) => {
        const now = state[item.dishId] ?? "idle";
        const failed = now !== "idle" && now !== "adding" && now !== "added";
        return (
          <li key={item.dishId} className="suggest-card" data-dish-id={item.dishId}>
            <div className="suggest-thumb">
              <FoodImage photo={photoForDish(item.name, item.dishId)} label={item.name} decorative sizes="72px" />
            </div>
            <div className="suggest-body">
              <p className="suggest-name">
                {item.vegType && <VegMark type={item.vegType} />} {item.name}
              </p>
              <p className="suggest-meta">
                {item.restaurantName} · ₹{item.price}
                {item.rating !== null && <> · ★{item.rating.toFixed(1)}</>}
              </p>
              <div className="suggest-actions">
                {item.restaurantId && (
                  <a className="button button-quiet small" href={menuHref(item.restaurantId)}>
                    View menu
                  </a>
                )}
                <button type="button" className="button small" disabled={now === "adding" || now === "added"} onClick={() => void add(item)}>
                  {now === "adding" ? "Adding…" : now === "added" ? "Added ✓" : "Add to cart"}
                </button>
              </div>
              {failed && (
                <p className="form-alert" role="alert">
                  {now}
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
