/** Pure rules for diet, allergens, budget, delivery and ETA, plus the records they read. */
import type pg from "pg";
import type { Db } from "../db/pool.js";
import { AppError } from "../errors.js";
import { ALLERGENS } from "../validation.js";

export const HIGH_VALUE_PAISE = 200_000;

export interface CommerceSettings {
  speedKmh: number;
  /** How much faster than real time simulated orders move. 1 delivers at the ETA. */
  simulationSpeed: number;
  confirmationTtlMs: number;
  now: () => Date;
}

export const DEFAULT_SETTINGS: CommerceSettings = {
  speedKmh: 20,
  simulationSpeed: 1,
  confirmationTtlMs: 10 * 60_000,
  now: () => new Date(),
};

export interface Commerce extends CommerceSettings {
  db: Db;
  /**
   * Set for calls made on someone's behalf whose authority can end, such as one chat turn. Runs
   * inside the changing transaction and throws to stop the change. Whatever it locks stays locked
   * until the commit, so the authority cannot end in between.
   */
  guard?: (client: pg.PoolClient) => Promise<void>;
  /**
   * Set for work the chat assistant does. Runs inside the transaction, just before the shop writes
   * a cart line, a confirmation or an order, and throws to stop it.
   */
  changeGuard?: (client: pg.PoolClient, change: "increase" | "reduce" | "preview" | "order") => Promise<void>;
}

export const commerce = (db: Db, settings: Partial<CommerceSettings> = {}): Commerce => ({
  ...DEFAULT_SETTINGS,
  ...settings,
  db,
});

export type Queryable = Pick<pg.Pool, "query">;

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | null;
  price_paise: number;
  prep_minutes: number;
  rating: number;
}

export interface Profile {
  diet: string | null;
  allergens: string[];
  city: string | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  default_budget_paise: number | null;
  version: number;
}

export interface Restrictions {
  diets: string[];
  allergens: string[];
  maxTotalPaise: number | null;
}

/** `lock` keeps the profile unchanged until the transaction ends. */
export async function loadProfile(db: Queryable, userId: string, lock = false): Promise<Profile> {
  const { rows } = await db.query<Profile>(
    `SELECT diet, allergens, city, address, lat, lng, default_budget_paise, version
       FROM profiles WHERE user_id = $1 ${lock ? "FOR SHARE" : ""}`,
    [userId],
  );
  if (!rows[0]) throw new AppError(404, "NOT_FOUND");
  return rows[0];
}

/** The profile's limits combined with the conversation's. Each side can only tighten. */
export function effectiveLimits(profile: Profile, extra: Restrictions) {
  const budgets = [profile.default_budget_paise, extra.maxTotalPaise].filter((value) => value !== null);
  return {
    diets: [...new Set([...(profile.diet ? [profile.diet] : []), ...extra.diets])],
    allergens: [...new Set([...profile.allergens, ...extra.allergens])],
    maxTotalPaise: budgets.length ? Math.min(...budgets) : null,
  };
}
export type Limits = ReturnType<typeof effectiveLimits>;

const DIET_RULES: Record<string, (dish: Dish) => boolean> = {
  veg: (dish) => dish.veg_type === "veg",
  jain: (dish) => dish.veg_type === "veg" && dish.jain_friendly,
  eggetarian: (dish) => dish.veg_type !== "nonveg",
  nonveg: () => true,
};
const KNOWN_ALLERGENS = new Set<string>(ALLERGENS);

/** Why this dish is unsafe for these limits. Empty when it is allowed. */
export function dishBlocks(dish: Dish, limits: Limits) {
  const blocks: ("DIET_BLOCKED" | "ALLERGEN_BLOCKED")[] = [];
  if (!limits.diets.every((diet) => DIET_RULES[diet]?.(dish))) blocks.push("DIET_BLOCKED");
  if (limits.allergens.length) {
    // A missing list, or a name this application does not know, cannot be called safe.
    const unknown = !dish.allergens || dish.allergens.some((name) => !KNOWN_ALLERGENS.has(name));
    if (unknown || dish.allergens!.some((name) => limits.allergens.includes(name))) blocks.push("ALLERGEN_BLOCKED");
  }
  return blocks;
}

const CITY_ALIASES: Record<string, string> = {
  bangalore: "Bengaluru",
  bombay: "Mumbai",
  "new delhi": "Delhi",
  madras: "Chennai",
  poona: "Pune",
};

export interface City {
  name: string;
  lat: number;
  lng: number;
}

/** The dataset city meant by `input`. Never substitutes a different city. */
export async function resolveCity(db: Queryable, input: string): Promise<City> {
  const { rows } = await db.query<City>(
    "SELECT city AS name, avg(lat) AS lat, avg(lng) AS lng FROM restaurants GROUP BY city ORDER BY city",
  );
  const wanted = input.trim().toLowerCase();
  const alias = Object.hasOwn(CITY_ALIASES, wanted) ? CITY_ALIASES[wanted]! : wanted;
  const city = rows.find((row) => row.name.toLowerCase() === alias.toLowerCase());
  if (!city) throw new AppError(422, "UNKNOWN_CITY", { validCities: rows.map((row) => row.name) });
  return city;
}

/** Where the user's orders go: saved coordinates, otherwise the centre of the city's restaurants. */
export async function deliveryPoint(db: Queryable, profile: Profile) {
  if (!profile.city) throw new AppError(422, "CITY_REQUIRED");
  const city = await resolveCity(db, profile.city);
  return { city: city.name, lat: profile.lat ?? city.lat, lng: profile.lng ?? city.lng };
}
export type Point = Awaited<ReturnType<typeof deliveryPoint>>;

export type DeliveryBlock = "CITY_REQUIRED" | "UNKNOWN_CITY" | "NOT_DELIVERABLE";

/**
 * Whether this user can have food from a city delivered. Only the profile city counts;
 * search and menu both use this, so they always agree.
 */
export async function deliveryCheck(db: Queryable, profile: Profile) {
  let home: Point | undefined;
  let missing: DeliveryBlock | undefined;
  try {
    home = await deliveryPoint(db, profile);
  } catch (error) {
    if (!(error instanceof AppError && (error.code === "CITY_REQUIRED" || error.code === "UNKNOWN_CITY"))) throw error;
    missing = error.code;
  }
  return (restaurantCity: string): { home: Point; reason: null } | { home: null; reason: DeliveryBlock } => {
    if (!home) return { home: null, reason: missing! };
    return home.city === restaurantCity ? { home, reason: null } : { home: null, reason: "NOT_DELIVERABLE" };
  };
}

// Each diet allows a subset of the next, so the first one present is the one in force.
const STRICTEST_FIRST = ["jain", "veg", "eggetarian", "nonveg"];
export const strictestDiet = (diets: string[]) => STRICTEST_FIRST.find((diet) => diets.includes(diet)) ?? null;

/** Straight-line distance in kilometres (haversine). */
export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12_742 * Math.asin(Math.sqrt(h));
}

export const etaMinutes = (prepMinutes: number, km: number, speedKmh: number) =>
  Math.ceil(prepMinutes + (km / speedKmh) * 60);

export const rupees = (paise: number) => paise / 100;
export const rupeesOrNull = (paise: number | null) => (paise === null ? null : paise / 100);
