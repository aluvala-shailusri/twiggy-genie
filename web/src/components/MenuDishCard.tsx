import type { Dish } from "../food/types";
import { allergenText, Rating, VegMark } from "./Badges";
import { ClockIcon } from "./Icons";

/** No picture: the catalog has no dish-specific photography, and a cuisine photo here would mislead. */
export function MenuDishCard({ dish, onOpen }: { dish: Dish; onOpen: (button: HTMLButtonElement) => void }) {
  return (
    <button type="button" className="card menu-dish" aria-haspopup="dialog" data-dish-id={dish.id} onClick={(e) => onOpen(e.currentTarget)}>
      <span className="card-title">
        <VegMark type={dish.vegType} />
        <h3>{dish.name}</h3>
      </span>
      <span className="meta">
        <Rating value={dish.rating} />
        <span>
          <ClockIcon />
          {dish.prepMinutes} min
        </span>
        {dish.spiceLevel > 0 && <span>Spice {dish.spiceLevel}/5</span>}
        {dish.jainFriendly && <span>Jain friendly</span>}
      </span>
      <span className="allergens">{allergenText(dish.allergens)}</span>
      <span className="price">₹{dish.price}</span>
    </button>
  );
}
