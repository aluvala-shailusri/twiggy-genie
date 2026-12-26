/** Shaped like the public catalog's answers (`GET /api/public/restaurants`). */
export interface Dish {
  id: string;
  name: string;
  /** Rupees, as the catalog states it. */
  price: number;
  vegType: "veg" | "egg" | "nonveg";
  jainFriendly: boolean;
  spiceLevel: number;
  /** null means unknown, which is not the same as none. */
  allergens: string[] | null;
  prepMinutes: number;
  rating: number;
}

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  isOpen: boolean;
  /** 1 to 3, shown as rupee signs. */
  priceBand: number;
  openHours: string | null;
}

/** A dish with where it comes from, so a card can lead to that restaurant's menu. */
export interface DishEntry {
  dish: Dish;
  restaurant: Pick<Restaurant, "id" | "name" | "cuisine" | "isOpen">;
}

export type DietFilter = "veg" | "jain" | "eggetarian" | "nonveg";
