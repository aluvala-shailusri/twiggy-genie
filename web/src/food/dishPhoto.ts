import { BASE_DISH_SLUG, DISH_IMAGE_INDEX, IMAGE_KEYS } from "./imageMap.generated";
import { LICENSED_FOR_DISH, licensed, PHOTOS, type PhotoId } from "./photos";
import type { DishEntry } from "./types";

/**
 * A dish's picture comes from its official ID, in the supplied pack's mapping. The picture is used only when it is
 * of the dish by that name: if the name shown is not the dish the mapping was made for, it is not used. Without an
 * ID (a name only), the whole base name must match a dish the pack has a picture of; nothing is guessed from words.
 * A dish with no picture gets the neutral placeholder, never a picture of something else.
 */

/** Lower case, accents and punctuation gone, so "Gulab-Jamun (2 pc)" is read as "gulab jamun 2 pc". */
export const normalizeDishName = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** A portion tag such as "(Large)" or "(Combo)" changes the price, not the dish. */
const VARIANT_SUFFIX = / \((?:Regular|Large|Special|Combo)\)$/i;
export const baseDishName = (name: string) => name.trim().replace(VARIANT_SUFFIX, "");

const SLUG_BY_NORMAL_NAME = new Map(Object.entries(BASE_DISH_SLUG).map(([name, slug]) => [normalizeDishName(name), slug]));
const slugOf = (key: string) => key.replace(/-\d$/, "");

/** The picture for a dish, or undefined when there is no reliable one. */
export function photoForDish(name: string, id?: string): PhotoId | undefined {
  const slug = SLUG_BY_NORMAL_NAME.get(normalizeDishName(baseDishName(name)));
  if (!slug) return undefined;
  const number = id && /^D\d{4}$/.test(id) ? Number(id.slice(1)) : 0;
  const mapped = IMAGE_KEYS[DISH_IMAGE_INDEX[number - 1] ?? -1];
  // The ID's own picture when it is a picture of this dish and is available; otherwise another picture of the same
  // dish: the pack's other variant, then the licensed one. Never a picture of a different dish.
  const candidates = [mapped && slugOf(mapped) === slug ? mapped : undefined, `${slug}-1`, `${slug}-2`, LICENSED_FOR_DISH[slug] && licensed(LICENSED_FOR_DISH[slug]!)];
  return candidates.find((key): key is string => !!key && !!PHOTOS[key]);
}

/** A photo per dish id. The same dish id shows the same photo wherever it appears. */
export function dishPhotos(entries: DishEntry[]): Map<string, PhotoId> {
  const photos = new Map<string, PhotoId>();
  for (const { dish } of entries) {
    const photo = photoForDish(dish.name, dish.id);
    if (photo) photos.set(dish.id, photo);
  }
  return photos;
}

export const initials = (name: string) =>
  name
    .split(/[\s-]+/)
    .filter((word) => /^\p{L}/u.test(word))
    .slice(0, 2)
    .map((word) => word[0]!.toUpperCase())
    .join("") || "TG";
