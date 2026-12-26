import type { Listing } from "../api/catalog";
import { Rating } from "./Badges";
import { menuHref } from "../router";
import { restaurantCover } from "../food/restaurantCover";
import { FoodImage } from "./FoodImage";

/** `data-restaurant-id` is how the menu step will find the restaurant to open. */
export function RestaurantCard({ listing, filtered }: { listing: Listing; filtered: boolean }) {
  const { restaurant, matchingDishCount } = listing;
  // The catalog has no restaurant photographs: this is a dish from this restaurant's menu, and is labelled as such.
  const cover = restaurantCover(restaurant.id);
  return (
    <article className="card restaurant-card" data-restaurant-id={restaurant.id}>
      <div className="card-media">
        <FoodImage photo={cover?.photo} label={restaurant.name} caption={restaurant.cuisine} decorative sizes="(min-width: 1100px) 410px, (min-width: 600px) 45vw, 92vw" />
        {cover && (
          <span className="photo-note" title={`A photo of ${cover.dish}, which is on ${restaurant.name}'s menu. Not a photo of the restaurant.`}>
            {cover.dish} · menu photo
          </span>
        )}
        <span className={`open-state ${restaurant.isOpen ? "is-open" : "is-closed"}`}>
          {restaurant.isOpen ? "Open for orders" : "Closed"}
        </span>
      </div>
      <div className="card-body">
        <div className="card-title">
          <h3>
            <a className="card-link" href={menuHref(restaurant.id)} data-menu-link={restaurant.id} aria-label={`${restaurant.name}, view menu`}>
              {restaurant.name}
            </a>
          </h3>
          <Rating value={restaurant.rating} />
        </div>
        <p className="meta">
          <span>{restaurant.cuisine}</span>
          <span>
            <span className="visually-hidden">Price band </span>
            {"₹".repeat(restaurant.priceBand)}
          </span>
          {restaurant.openHours && <span>{restaurant.openHours.replace("-", "–")}</span>}
        </p>
        <p className="price-row">
          <span className="allergens">
            {matchingDishCount} {filtered ? "matching " : ""}
            {matchingDishCount === 1 ? "dish" : "dishes"}
          </span>
          <span className="card-action" aria-hidden="true">View menu →</span>
        </p>
      </div>
    </article>
  );
}
