import type { PhotoId } from "../food/photos";
import type { DishEntry } from "../food/types";
import { menuHref } from "../router";
import { allergenText, Rating, VegMark } from "./Badges";
import { FoodImage } from "./FoodImage";
import { ClockIcon } from "./Icons";

/** A photo only when the dish's own name matches one; otherwise a placeholder. `data-restaurant-id` opens the menu. */
export function DishCard({ entry: { dish, restaurant }, photo }: { entry: DishEntry; photo?: PhotoId }) {
  return (
    <article className="card dish-card" data-restaurant-id={restaurant.id} data-dish-id={dish.id}>
      <div className="card-media">
        <FoodImage photo={photo} label={dish.name} caption={restaurant.cuisine} sizes="(min-width: 1100px) 300px, (min-width: 600px) 45vw, 92vw" />
      </div>
      <div className="card-body">
        <div className="card-title">
          <VegMark type={dish.vegType} />
          <h3>{dish.name}</h3>
        </div>
        <p className="from">
          <a className="card-link" href={menuHref(restaurant.id)} data-menu-link={restaurant.id} aria-label={`View menu at ${restaurant.name}`}>
            {restaurant.name}
          </a>{" "}
          · {restaurant.cuisine}
        </p>
        <p className="meta">
          <Rating value={dish.rating} />
          <span>
            <ClockIcon />
            {dish.prepMinutes} min
          </span>
          {dish.spiceLevel > 0 && <span>Spice {dish.spiceLevel}/5</span>}
        </p>
        <p className="allergens">{allergenText(dish.allergens)}</p>
        <p className="price-row">
          <span className="price">₹{dish.price}</span>
          <span className="card-action" aria-hidden="true">View menu →</span>
        </p>
      </div>
    </article>
  );
}
