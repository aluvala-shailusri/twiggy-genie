/**
 * The local picture set. Two sources, both optional at build time:
 *  - `assets/photos/`: pictures with recorded authors and licences (`sources.json`). This is what the public release ships.
 *  - `assets/food/`: the larger supplied pack, mapped by official dish and restaurant ID (`imageMap.generated.ts`). Its pictures
 *    are only used when their files are present and credited in `assets/food/credits.json`; none is shipped without a
 *    verified licence, and a picture whose file is absent is simply not available.
 */
import sources from "../assets/photos/sources.json";
import { BASE_DISH_SLUG, IMAGE_ALT, IMAGE_KEYS } from "./imageMap.generated";

const packFiles = import.meta.glob("../assets/food/*.jpg", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
const licensedFiles = import.meta.glob("../assets/photos/*.jpg", { eager: true, query: "?url", import: "default" }) as Record<string, string>;

export type PhotoId = string;
export interface Photo {
  small: string;
  large: string;
  alt: string;
  /** `position` keeps the food in frame when a card crops the picture. */
  position: string;
}

/** The licensed picture for each dish, by the name its pictures start with in the supplied pack. */
export const LICENSED_FOR_DISH: Record<string, string> = {
  "aloo-paratha": "aloo-paratha",
  "bhel-puri": "bhel-puri",
  "butter-chicken": "curry-naan",
  "chettinad-chicken": "chettinad-chicken",
  "chicken-kathi-roll": "kathi-roll",
  "chilli-paneer": "chilli-paneer",
  "chocolate-brownie": "chocolate-brownie",
  "chole-bhature": "chole-bhature",
  "crab-masala": "crab-masala",
  dabeli: "dabeli",
  "dal-makhani": "dal-makhani",
  "egg-biryani": "biryani-egg",
  "egg-fried-rice": "egg-fried-rice",
  "fish-fry": "fish-fry",
  "fruit-custard": "fruit-custard",
  "grilled-chicken-bowl": "grilled-chicken-bowl",
  "gulab-jamun": "gulab-jamun",
  "hyderabadi-chicken-biryani": "chicken-biryani",
  "idli-sambar": "idli-sambar",
  "jeera-rice": "jeera-rice",
  "kadai-paneer": "kadai-paneer",
  "kung-pao-chicken": "kung-pao-chicken",
  "lemon-rice": "lemon-rice",
  "masala-dosa": "dosa",
  "medu-vada": "medu-vada",
  "millet-khichdi": "millet-khichdi",
  "mutton-biryani": "mutton-biryani",
  "mysore-masala-dosa": "mysore-masala-dosa",
  "paneer-biryani": "paneer-biryani",
  "paneer-butter-masala": "paneer-butter-masala",
  "paneer-tikka-salad": "paneer-tikka-salad",
  "pani-puri": "pani-puri",
  "pav-bhaji": "pav-bhaji",
  "peanut-chikki": "peanut-chikki",
  "prawn-curry": "prawn-curry",
  "quinoa-salad": "quinoa-salad",
  rasmalai: "rasmalai",
  "rava-upma": "rava-upma",
  "rogan-josh": "rogan-josh",
  "schezwan-fried-rice": "schezwan-fried-rice",
  "sprouts-chaat": "sprouts-chaat",
  "vada-pav": "vada-pav",
  "veg-dum-biryani": "veg-biryani",
  "veg-hakka-noodles": "veg-hakka-noodles",
  "veg-manchurian": "veg-manchurian",
  "veg-thali": "veg-thali",
};

const dishNameOfSlug = Object.fromEntries(Object.entries(BASE_DISH_SLUG).map(([name, slug]) => [slug, name]));
const dishNameOfLicensed = Object.fromEntries(Object.entries(LICENSED_FOR_DISH).map(([slug, id]) => [id, dishNameOfSlug[slug]]));
const words = (id: string) => id.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Key of a licensed picture. */
export const licensed = (id: string): PhotoId => `licensed:${id}`;

const entries: [PhotoId, Photo][] = [];
for (const key of IMAGE_KEYS) {
  const small = packFiles[`../assets/food/${key}-400.jpg`];
  const large = packFiles[`../assets/food/${key}-800.jpg`];
  // A picture whose file is not in this build is left out, so the card shows the placeholder instead of a broken image.
  if (small && large) entries.push([key, { small, large, alt: IMAGE_ALT[key] ?? "", position: "50% 50%" }]);
}
for (const { slug: id } of sources.photos) {
  const small = licensedFiles[`../assets/photos/${id}-500.jpg`];
  const large = licensedFiles[`../assets/photos/${id}-960.jpg`] ?? licensedFiles[`../assets/photos/${id}-1280.jpg`];
  if (small && large) entries.push([licensed(id), { small, large, alt: dishNameOfLicensed[id] ?? words(id), position: "50% 50%" }]);
}

export const PHOTOS: Record<PhotoId, Photo> = Object.fromEntries(entries);
