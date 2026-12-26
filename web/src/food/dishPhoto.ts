import type { PhotoId } from "./photos";
import type { DishEntry } from "./types";

/** A photo is used only when the dish's own name says it is that dish. */
const MATCHES: [RegExp, PhotoId][] = [
  [/\bdosa\b/i, "dosa"],
  [/\bidli\b/i, "idli-sambar"],
  [/pav\s*bhaji/i, "pav-bhaji"],
  [/paneer\s*tikka/i, "paneer-tikka"],
  [/gulab\s*jamun/i, "gulab-jamun"],
  [/\begg\b.*biryani|biryani.*\begg\b/i, "biryani-egg"],
  [/biryani/i, "biryani-platter"],
  [/noodles?|chow\s*mein/i, "noodles"],
];

export const photoForDish = (name: string): PhotoId | undefined => MATCHES.find(([pattern]) => pattern.test(name))?.[1];

/** One photo is shown once per list: a second dish that matches the same picture gets a placeholder instead. */
export function dishPhotos(entries: DishEntry[]): Map<string, PhotoId> {
  const used = new Set<PhotoId>();
  const photos = new Map<string, PhotoId>();
  for (const { dish } of entries) {
    const photo = photoForDish(dish.name);
    if (photo && !used.has(photo)) {
      used.add(photo);
      photos.set(dish.id, photo);
    }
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
