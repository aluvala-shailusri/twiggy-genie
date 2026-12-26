/**
 * What the server's codes mean to a person. The codes are the server's; only the wording is here,
 * and a code this table does not know is shown as a plain failure, never guessed at.
 */
export const REFUSALS: Record<string, string> = {
  DIET_BLOCKED: "This dish doesn’t fit the diet in force on your account or cart.",
  ALLERGEN_BLOCKED: "This dish contains, or may contain, an allergen you’ve asked to avoid, or its allergens aren’t known.",
  RESTAURANT_CLOSED: "This restaurant is closed right now.",
  NOT_DELIVERABLE: "This restaurant doesn’t deliver to the city in your profile.",
  CITY_REQUIRED: "Set your city in your profile first.",
  UNKNOWN_CITY: "The city in your profile isn’t one we serve. Choose one in your profile.",
  PROFILE_INCOMPLETE: "Set your diet in your profile first.",
  BUDGET_EXCEEDED: "This would take the cart over your budget.",
  INVALID_QUANTITY: "That quantity isn’t allowed.",
  NOT_FOUND: "That dish isn’t available any more.",
  DIFFERENT_RESTAURANT: "Your cart has dishes from another restaurant.",
  CART_STALE: "Your cart was out of date, so it was reloaded.",
  CART_CHANGES_STOPPED: "Cart changes are paused.",
  UNAUTHENTICATED: "Your session has expired.",
};

export const refusalText = (code: string | null) => (code && REFUSALS[code]) || "That couldn’t be done. Nothing was changed.";

/** Where the person can fix it. */
export const FIX_IN_PROFILE = new Set(["CITY_REQUIRED", "UNKNOWN_CITY", "PROFILE_INCOMPLETE", "NOT_DELIVERABLE"]);
