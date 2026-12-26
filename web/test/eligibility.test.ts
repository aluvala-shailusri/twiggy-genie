import { expect, test } from "vitest";
import { blockedReason } from "../src/food/eligibility";
import type { Dish } from "../src/food/types";

const dish = (extra: Partial<Dish> = {}): Dish => ({ id: "D1", name: "Peanut Chikki", price: 90, vegType: "veg", jainFriendly: true, spiceLevel: 0, allergens: ["peanut"], prepMinutes: 10, rating: 4.9, ...extra });
const none = { diet: null, allergens: [] };

test("a closed restaurant, a diet mismatch and an allergen each block the button, with the right reason", () => {
  expect(blockedReason(dish(), false, none)).toBe("RESTAURANT_CLOSED");
  expect(blockedReason(dish({ vegType: "nonveg", allergens: [] }), true, { diet: "veg", allergens: [] })).toBe("DIET_BLOCKED");
  expect(blockedReason(dish(), true, { diet: "veg", allergens: ["peanut"] })).toBe("ALLERGEN_BLOCKED");
});

test("an allergic person is not offered Peanut Chikki, and a dish with unknown allergens is treated as unsafe", () => {
  expect(blockedReason(dish({ allergens: null }), true, { diet: null, allergens: ["peanut"] })).toBe("ALLERGEN_BLOCKED");
  expect(blockedReason(dish({ allergens: ["mystery"] }), true, { diet: null, allergens: ["dairy"] })).toBe("ALLERGEN_BLOCKED");
  expect(blockedReason(dish({ allergens: [] }), true, { diet: null, allergens: ["peanut"] })).toBeNull();
});

test("each diet follows the backend's rule, and nothing is blocked when nothing is known", () => {
  const egg = dish({ vegType: "egg", allergens: [], jainFriendly: false });
  expect(blockedReason(egg, true, { diet: "eggetarian", allergens: [] })).toBeNull();
  expect(blockedReason(egg, true, { diet: "veg", allergens: [] })).toBe("DIET_BLOCKED");
  expect(blockedReason(dish({ jainFriendly: false, allergens: [] }), true, { diet: "jain", allergens: [] })).toBe("DIET_BLOCKED");
  expect(blockedReason(dish({ vegType: "nonveg", allergens: [] }), true, { diet: "nonveg", allergens: [] })).toBeNull();
  expect(blockedReason(dish(), undefined, null)).toBeNull(); // the server decides when the page does not know
});
