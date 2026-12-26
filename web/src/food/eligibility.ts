import type { Dish } from "./types";

/** What the server reports as in force for this person: their profile and their cart's limits together. */
export interface InForce {
  diet: string | null;
  allergens: string[];
}

const ALLOWS: Record<string, (dish: Dish) => boolean> = {
  veg: (dish) => dish.vegType === "veg",
  jain: (dish) => dish.vegType === "veg" && dish.jainFriendly,
  eggetarian: (dish) => dish.vegType !== "nonveg",
  nonveg: () => true,
};
const KNOWN = new Set(["dairy", "egg", "gluten", "peanut", "shellfish", "soy", "tree_nut"]);

/**
 * Why this dish cannot be added, mirroring the server's rules so a button can say so in advance. This is only a hint:
 * the server decides again on every add, preview and placement. Null means nothing known is in the way.
 */
export function blockedReason(dish: Dish, restaurantOpen: boolean | undefined, inForce: InForce | null): "RESTAURANT_CLOSED" | "DIET_BLOCKED" | "ALLERGEN_BLOCKED" | null {
  if (restaurantOpen === false) return "RESTAURANT_CLOSED";
  if (!inForce) return null;
  if (inForce.diet && !(ALLOWS[inForce.diet]?.(dish) ?? false)) return "DIET_BLOCKED";
  if (inForce.allergens.length) {
    // A missing list, or a name this app does not know, cannot be called safe.
    const unknown = !dish.allergens || dish.allergens.some((name) => !KNOWN.has(name));
    if (unknown || dish.allergens!.some((name) => inForce.allergens.includes(name))) return "ALLERGEN_BLOCKED";
  }
  return null;
}
