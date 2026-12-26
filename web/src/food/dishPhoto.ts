import type { PhotoId } from "./photos";
import type { DishEntry } from "./types";

/**
 * A photo is shown only when the dish itself is what the picture shows. Each family names the words
 * that must be present and the words that mean it is a different dish (a paneer tikka *roll* is not
 * the sizzler in the photo). Anything not matched gets a placeholder, which is better than a wrong photo.
 */
interface Family {
  photo: PhotoId;
  has: RegExp;
  not?: RegExp;
}

/** Variants first: a more specific family must win over a general one. */
const FAMILIES: Family[] = [
  { photo: "biryani-egg", has: /\begg biryani\b|\bbiryani egg\b|\bmuttai biryani\b/, not: /\b(chicken|mutton|fish|prawn|paneer)\b/ },
  { photo: "biryani-platter", has: /\bbiryani\b/, not: /\b(egg|masala chips|flavou?red|rice only)\b|\bmuttai\b/ },
  { photo: "dosa", has: /\bdosa\b|\bdosai\b/, not: /\b(batter|podi|mix|chutney|sandwich|pizza)\b/ },
  { photo: "idli-sambar", has: /\bidli\b|\bidly\b/, not: /\b(fry|upma|burger|pizza|podi|batter)\b/ },
  { photo: "pav-bhaji", has: /\b(pav|pao|paav) bhaji\b/, not: /\b(pizza|fondue|sandwich|sandwhich|burger|dosa|roll|cone)\b/ },
  { photo: "paneer-tikka", has: /\bpaneer tikka\b/, not: /\b(masala|roll|wrap|pizza|sandwich|biryani|butter|kebab roll|paratha|kulcha|sub|burger)\b/ },
  { photo: "gulab-jamun", has: /\bgulab jamun\b|\bgulabjamun\b/, not: /\b(cheesecake|ice cream|kulfi|shake|cake|brownie|tart|pie|sundae)\b/ },
  { photo: "noodles", has: /\bnoodles?\b|\bchow mein\b|\bchowmein\b/, not: /\b(soup|salad|rice|manchurian|burger|sandwich|roll|pizza|bowl)\b/ },
];

/** Lower case, accents and punctuation gone, so "Gulab-Jamun (2 pc)" is read as "gulab jamun 2 pc". */
export const normalizeDishName = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export const photoForDish = (name: string): PhotoId | undefined => {
  const text = normalizeDishName(name);
  return FAMILIES.find(({ has, not }) => has.test(text) && !(not && not.test(text)))?.photo;
};

/** One picture is shown once per list: a second dish that matches the same picture gets a placeholder instead. */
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
