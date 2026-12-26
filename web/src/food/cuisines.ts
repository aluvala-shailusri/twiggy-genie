import type { PhotoId } from "./photos";
import type { DietFilter } from "./types";

/**
 * The dataset's six cities and eight cuisines. The API has no endpoint that lists them, so they
 * are written here and checked against the dataset by a test. An unknown city is refused by the
 * API with 422, and the screen handles that.
 */
export const CITIES = ["Bengaluru", "Chennai", "Delhi", "Hyderabad", "Mumbai", "Pune"] as const;
export const DEFAULT_CITY = CITIES[0];

export const CUISINES = [
  "Biryani",
  "Chinese",
  "Desserts",
  "Healthy",
  "North Indian",
  "Seafood",
  "South Indian",
  "Street Food",
] as const;

/**
 * A photo of the cuisine in general, never of a particular dish. Cuisines with no suitable photo
 * are left out and show the plain placeholder.
 */
export const CUISINE_PHOTO: Partial<Record<string, PhotoId>> = {
  Biryani: "biryani-platter",
  Chinese: "noodles",
  Desserts: "gulab-jamun",
  "North Indian": "curry-naan",
  "South Indian": "dosa",
  "Street Food": "pav-bhaji",
};

export const DIET_OPTIONS: { value: DietFilter; label: string }[] = [
  { value: "veg", label: "Vegetarian" },
  { value: "jain", label: "Jain" },
  { value: "eggetarian", label: "Eggetarian" },
  { value: "nonveg", label: "Non-vegetarian" },
];

/** Dish price caps in rupees: the API filters dishes at or under this. */
export const PRICE_OPTIONS = [150, 250, 350, 500];
export const RATING_OPTIONS = [3.5, 4, 4.5];

/** The server's own aliases for a city (see `CITY_ALIASES` in its policy code). */
export const CITY_ALIASES: Record<string, string> = {
  bangalore: "Bengaluru",
  bombay: "Mumbai",
  "new delhi": "Delhi",
  madras: "Chennai",
  poona: "Pune",
};

export const ALLERGEN_OPTIONS = [
  { value: "dairy", label: "Dairy" },
  { value: "egg", label: "Egg" },
  { value: "gluten", label: "Gluten" },
  { value: "peanut", label: "Peanut" },
  { value: "shellfish", label: "Shellfish" },
  { value: "soy", label: "Soy" },
  { value: "tree_nut", label: "Tree nut" },
] as const;
