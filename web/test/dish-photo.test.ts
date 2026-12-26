import { expect, test } from "vitest";
import { dishPhotos, normalizeDishName, photoForDish } from "../src/food/dishPhoto";

const entry = (id: string, name: string) => ({ dish: { id, name } as never, restaurant: {} as never });

test("a photo is chosen when the dish is what the picture shows", () => {
  const cases: [string, string][] = [
    ["Masala Dosa", "dosa"],
    ["Mysore Masala Dosai", "dosa"],
    ["Idli Sambar", "idli-sambar"],
    ["Thatte Idly", "idli-sambar"],
    ["Veg Dum Biryani", "biryani-platter"],
    ["Hyderabadi Chicken Biryani", "biryani-platter"],
    ["Egg Biryani", "biryani-egg"],
    ["Paneer Tikka", "paneer-tikka"],
    ["Gulab-Jamun (2 pc)", "gulab-jamun"],
    ["Pav Bhaji", "pav-bhaji"],
    ["Paav Bhaji Extra Butter", "pav-bhaji"],
    ["Veg Hakka Noodles", "noodles"],
    ["Chow Mein", "noodles"],
  ];
  for (const [name, photo] of cases) expect(photoForDish(name), name).toBe(photo);
});

test("no photo is shown for a different dish, even a similar one", () => {
  const none = [
    "Rasmalai",
    "Chocolate Brownie",
    "Fruit Custard",
    "Peanut Chikki",
    "Gulab Jamun Cheesecake",
    "Gulab Jamun Ice Cream",
    "Veg Fried Rice",
    "Veg Manchurian",
    "Noodle Soup",
    "Paneer Tikka Masala",
    "Paneer Tikka Roll",
    "Paneer Butter Masala",
    "Pav Bhaji Pizza",
    "Onion Bhaji",
    "Idli Fry",
    "Dosa Batter",
    "Butter Chicken",
    "Biryani Rice Only Raita",
    "Butter Naan",
  ];
  for (const name of none) expect(photoForDish(name), name).toBeUndefined();
});

test("names are normalized before matching", () => {
  expect(normalizeDishName("  Gulab-Jamun (2 PC) ")).toBe("gulab jamun 2 pc");
  expect(photoForDish("PANEER   TIKKA!!")).toBe("paneer-tikka");
});

test("one picture is used once in a grid; the rest get placeholders", () => {
  const photos = dishPhotos([
    entry("1", "Masala Dosa"),
    entry("2", "Plain Dosa"),
    entry("3", "Veg Dum Biryani"),
    entry("4", "Chicken Biryani"),
    entry("5", "Egg Biryani"),
    entry("6", "Rasmalai"),
  ]);
  expect(Object.fromEntries(photos)).toEqual({ "1": "dosa", "3": "biryani-platter", "5": "biryani-egg" });
  expect(new Set(photos.values()).size).toBe(photos.size);
});
