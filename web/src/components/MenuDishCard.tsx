import type { Dish } from "../food/types";
import type { PhotoId } from "../food/photos";
import { allergenText, Rating, VegMark } from "./Badges";
import { FoodImage } from "./FoodImage";
import { ClockIcon } from "./Icons";

/** A row: the picture only when the dish's own name matches one, otherwise a placeholder. Pressing it opens the dish, where it is added. */
export function MenuDishCard({ dish, onOpen, photo, cuisine }: { dish: Dish; onOpen: (button: HTMLButtonElement) => void; photo?: PhotoId; cuisine?: string }) {
  return (
    <button type="button" className="card menu-dish" aria-haspopup="dialog" data-dish-id={dish.id} onClick={(e) => onOpen(e.currentTarget)}>
      <span className="menu-dish-media">
        <FoodImage photo={photo} label={dish.name} caption={cuisine} sizes="160px" />
      </span>
      <span className="menu-dish-body">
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
      </span>
      <span className="menu-dish-side">
        <span className="price">₹{dish.price}</span>
        <span className="add-pill" aria-hidden="true">Add</span>
      </span>
    </button>
  );
}
