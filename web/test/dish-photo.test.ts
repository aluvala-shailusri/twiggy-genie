import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { baseDishName, dishPhotos, normalizeDishName, photoForDish } from "../src/food/dishPhoto";
import { PHOTOS } from "../src/food/photos";
import { restaurantCover } from "../src/food/restaurantCover";

const root = join(import.meta.dirname, "../../twiggy_genie_v1");
const dishes: { id: string; name: string; restaurant_id: string; rating: number }[] = JSON.parse(readFileSync(join(root, "dishes.json"), "utf8"));
const restaurants: { id: string; cuisine: string }[] = JSON.parse(readFileSync(join(root, "restaurants.json"), "utf8"));
const slug = (key: string) => key.replace(/-\d$/, "");
const entry = (id: string, name: string) => ({ dish: { id, name } as never, restaurant: {} as never });

test("every dish in the catalog gets the picture mapped to its own ID, and it is a picture of that dish", () => {
  const used = new Set<string>();
  for (const { id, name } of dishes) {
    const photo = photoForDish(name, id);
    expect(photo, `${id} ${name}`).toBeDefined();
    expect(PHOTOS[photo!], `${id} ${photo}`).toBeDefined();
    expect(PHOTOS[photo!]!.alt, id).toBe(baseDishName(name));
    expect(photo, id).toMatch(/^licensed:/);
    used.add(photo!);
  }
  expect(dishes).toHaveLength(3000);
  // Every one of the 46 dishes has a picture of its own.
  expect(new Set([...used].map((key) => (PHOTOS[key]!.alt))).size).toBe(46);
});

test("the same dish ID always shows the same picture, in every place a dish is listed", () => {
  const photos = dishPhotos(dishes.slice(0, 50).map(({ id, name }) => entry(id, name)));
  for (const { id, name } of dishes.slice(0, 50)) expect(photos.get(id)).toBe(photoForDish(name, id));
  expect(photoForDish("Masala Dosa", "D0010")).toBe(photoForDish("Masala Dosa", "D0010"));
  expect(photoForDish("Masala Dosa", "D0010")).toBe("licensed:dosa");
});

test("a picture is never used for a different dish than the ID's", () => {
  // D0002 is a Chettinad Chicken. Shown under another name, its picture is not used for that name.
  expect(photoForDish("Masala Dosa", "D0002")).toBe("licensed:dosa");
  expect(photoForDish("Chettinad Chicken", "D0002")).toBe("licensed:chettinad-chicken");
  expect(photoForDish("Masala Dosa", "D9999")).toBe("licensed:dosa");
  expect(photoForDish("Masala Dosa", "not-an-id")).toBe("licensed:dosa");
});

test("a name alone matches only a whole dish name, never a similar one", () => {
  for (const name of ["Gulab Jamun Cheesecake", "Gobi Manchurian", "Chicken Manchurian", "Paneer Tikka", "Dosa Batter", "Pav Bhaji Pizza", "Butter Naan", "Biryani", "Noodle Soup", ""]) {
    expect(photoForDish(name), name).toBeUndefined();
  }
  expect(photoForDish("Veg Manchurian (Large)")).toBe("licensed:veg-manchurian");
  expect(photoForDish("  gulab-jamun ")).toBe("licensed:gulab-jamun"); // punctuation and case are ignored, words are not
  expect(photoForDish("GULAB JAMUN")).toBe("licensed:gulab-jamun");
  expect(photoForDish("Veg Thali (Coastal) (Combo)")).toBe("licensed:veg-thali");
});

test("names are normalized and portion tags ignored", () => {
  expect(normalizeDishName("  Gulab-Jamun (2 PC) ")).toBe("gulab jamun 2 pc");
  expect(baseDishName("Chicken Biryani (Large)")).toBe("Chicken Biryani");
  expect(baseDishName("Veg Thali (Coastal)")).toBe("Veg Thali (Coastal)");
});

test("every restaurant has a cover, and it shows a dish that is on that restaurant's own menu", () => {
  const menu = new Map<string, Set<string>>();
  for (const d of dishes) (menu.get(d.restaurant_id) ?? menu.set(d.restaurant_id, new Set()).get(d.restaurant_id)!).add(baseDishName(d.name));
  expect(restaurants).toHaveLength(120);
  let sameDishPicture = 0;
  for (const { id } of restaurants) {
    const cover = restaurantCover(id);
    expect(cover, id).toBeDefined();
    expect(PHOTOS[cover!.photo], id).toBeDefined();
    expect(menu.get(id)!.has(cover!.dish), `${id} shows ${cover!.dish}, which is not on its menu`).toBe(true);
    // Without the family pictures, a cover is the picture of the dish it names, and is that dish's picture.
    expect(cover!.photo).toBe(photoForDish(cover!.dish));
    sameDishPicture++;
  }
  expect(sameDishPicture).toBe(120);
});

test("an unknown restaurant has no cover", () => {
  for (const id of ["R000", "R121", "R1", "", "D0001", "r001"]) expect(restaurantCover(id), id).toBeUndefined();
});
