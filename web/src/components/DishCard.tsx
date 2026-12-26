import { AddToCart } from "../cart/AddToCart";
import type { PhotoId } from "../food/photos";
import type { DishEntry } from "../food/types";
import { menuHref } from "../router";
import { allergenText, VEG_LABEL } from "./Badges";
import { FoodImage } from "./FoodImage";
import { ClockIcon, StarIcon } from "./Icons";

const VEG_BADGE = { veg: "Veg", egg: "Egg", nonveg: "Non-veg" };

/** A photo only when the dish's own name matches one; otherwise a placeholder. `data-restaurant-id` opens the menu. */
export function DishCard({ entry: { dish, restaurant }, photo }: { entry: DishEntry; photo?: PhotoId }) {
  return (
    <article className="card dish-card" data-restaurant-id={restaurant.id} data-dish-id={dish.id}>
      <div className="card-media">
        <FoodImage photo={photo} label={dish.name} caption={restaurant.cuisine} sizes="(min-width: 1100px) 300px, (min-width: 600px) 45vw, 46vw" />
        <span className={`badge-veg is-${dish.vegType}`} title={VEG_LABEL[dish.vegType]}>
          {VEG_BADGE[dish.vegType]}
          <span className="visually-hidden"> ({VEG_LABEL[dish.vegType]})</span>
        </span>
        <span className="badge-rating">
          <StarIcon />
          <span className="visually-hidden">Rated </span>
          {dish.rating.toFixed(1)}
        </span>
      </div>
      <div className="card-body">
        <h3>{dish.name}</h3>
        <p className="price-line">
          <span className="price">₹{dish.price}</span>
        </p>
        <p className="meta">
          <span>
            <ClockIcon />
            {dish.prepMinutes} mins
          </span>
          {dish.spiceLevel > 0 && <span>Spice {dish.spiceLevel}/5</span>}
        </p>
        <p className="from">
          <a className="card-link" href={menuHref(restaurant.id)} data-menu-link={restaurant.id} aria-label={`View menu at ${restaurant.name}`}>
            {restaurant.name}
          </a>{" "}
          · {restaurant.cuisine}
        </p>
        <p className="allergens">{allergenText(dish.allergens)}</p>
        <AddToCart dish={dish} restaurantName={restaurant.name} restaurantOpen={restaurant.isOpen} route={{ name: "home" }} onClose={() => undefined} variant="card" />
      </div>
    </article>
  );
}
