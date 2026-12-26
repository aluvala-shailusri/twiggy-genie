/**
 * The catalog as anyone may read it, signed in or not. It takes no user, writes nothing and
 * selects only the columns it returns, so a restaurant's description and location are never read.
 * Nothing here is filtered for anyone's diet or allergies beyond the `diet` that was asked for.
 */
import { z } from "zod";
import { AppError } from "../errors.js";
import { ALLERGENS, catalogIdSchema, DIETS, toPaise } from "../validation.js";
import { dishBlocks, resolveCity, rupees, type Dish, type Queryable, type Restaurant } from "./policy.js";

const DISHES_PER_RESULT = 5;
export const PUBLIC_PAGE_MAX = 50;
const MAX_OFFSET = 1000;

/** Query values are text, and only plain decimals are numbers: not "", "1e3", "0x10" or " 5". */
const numeric = z
  .string()
  .regex(/^\d{1,6}(\.\d{1,2})?$/, "Must be a number")
  .transform(Number);
const whole = (min: number, max: number) => numeric.pipe(z.int().min(min).max(max));
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !value.includes("\0"), "Must not contain NUL characters");

const page = (fallback: number) => ({
  limit: whole(1, PUBLIC_PAGE_MAX).default(fallback),
  offset: whole(0, MAX_OFFSET).default(0),
});

const listSchema = z.strictObject({
  city: text(80),
  q: text(80).optional(),
  cuisine: text(40).optional(),
  diet: z.enum(DIETS).optional(),
  /** Minimum spice level. */
  spice: whole(0, 5).optional(),
  maxDishPrice: numeric.pipe(z.number().positive().max(100_000)).optional(),
  minRating: numeric.pipe(z.number().max(5)).optional(),
  ...page(10),
});
const menuSchema = z.strictObject(page(PUBLIC_PAGE_MAX));

type RestaurantRow = Omit<Restaurant, "description" | "lat" | "lng">;

const RESTAURANT_COLUMNS = "id, name, city, cuisine, rating, open_hours, is_open, price_band";
const DISH_COLUMNS = `d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens,
  d.price_paise, d.prep_minutes, d.rating`;

/** Dataset text is data from outside: one short line, without control or direction characters. */
const label = (value: string) => value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 80);
const HOURS = /^\d{2}:\d{2}-\d{2}:\d{2}$/;
const KNOWN_ALLERGENS = new Set<string>(ALLERGENS);

// Both views name every field, so a new column is not published by being added.
const restaurantView = (restaurant: RestaurantRow) => ({
  id: restaurant.id,
  name: label(restaurant.name),
  city: label(restaurant.city),
  cuisine: label(restaurant.cuisine),
  rating: restaurant.rating,
  isOpen: restaurant.is_open,
  openHours: HOURS.test(restaurant.open_hours) ? restaurant.open_hours : null,
  priceBand: restaurant.price_band,
});

const dishView = (dish: Dish) => ({
  id: dish.id,
  name: label(dish.name),
  price: rupees(dish.price_paise),
  vegType: dish.veg_type,
  jainFriendly: dish.jain_friendly,
  spiceLevel: dish.spice_level,
  /** null means unknown, including a list with a name this application does not know. */
  allergens: dish.allergens?.every((name) => KNOWN_ALLERGENS.has(name)) ? dish.allergens : null,
  prepMinutes: dish.prep_minutes,
  rating: dish.rating,
});

const paged = <T>(all: T[], offset: number, limit: number) => ({
  total: all.length,
  nextOffset: offset + limit < all.length && offset + limit <= MAX_OFFSET ? offset + limit : null,
  items: all.slice(offset, offset + limit),
});

/** Filtering and order follow the signed-in search in catalog.ts. */
export async function publicRestaurants(db: Queryable, input: unknown) {
  const query = listSchema.parse(input);
  const city = await resolveCity(db, query.city);
  const { rows: restaurants } = await db.query<RestaurantRow>(
    `SELECT ${RESTAURANT_COLUMNS} FROM restaurants WHERE city = $1`,
    [city.name],
  );
  const { rows: dishes } = await db.query<Dish>(
    `SELECT ${DISH_COLUMNS} FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
      WHERE r.city = $1 ORDER BY d.rating DESC, d.id`,
    [city.name],
  );
  const byRestaurant = new Map<string, Dish[]>();
  for (const dish of dishes) {
    const list = byRestaurant.get(dish.restaurant_id);
    if (list) list.push(dish);
    else byRestaurant.set(dish.restaurant_id, [dish]);
  }
  const needle = query.q?.toLowerCase();
  const limits = { diets: query.diet ? [query.diet] : [], allergens: [], maxTotalPaise: null };
  const priceCap = query.maxDishPrice === undefined ? Infinity : toPaise(query.maxDishPrice);

  const results = restaurants.flatMap((restaurant) => {
    if (query.cuisine && restaurant.cuisine.toLowerCase() !== query.cuisine.toLowerCase()) return [];
    if (query.minRating !== undefined && restaurant.rating < query.minRating) return [];
    const wholeRestaurant =
      !needle || restaurant.name.toLowerCase().includes(needle) || restaurant.cuisine.toLowerCase().includes(needle);
    const matches = (byRestaurant.get(restaurant.id) ?? []).filter(
      (dish) =>
        (wholeRestaurant || dish.name.toLowerCase().includes(needle!)) &&
        !dishBlocks(dish, limits).length &&
        dish.price_paise <= priceCap &&
        (query.spice === undefined || dish.spice_level >= query.spice),
    );
    return matches.length ? [{ restaurant, matches }] : [];
  });
  results.sort(
    (a, b) =>
      Number(b.restaurant.is_open) - Number(a.restaurant.is_open) ||
      b.restaurant.rating - a.restaurant.rating ||
      a.restaurant.id.localeCompare(b.restaurant.id),
  );
  const { items, ...position } = paged(results, query.offset, query.limit);
  return {
    city: city.name,
    ...position,
    restaurants: items.map(({ restaurant, matches }) => ({
      ...restaurantView(restaurant),
      matchingDishCount: matches.length,
      dishes: matches.slice(0, DISHES_PER_RESULT).map(dishView),
    })),
  };
}

export async function publicMenu(db: Queryable, restaurantId: string, input: unknown) {
  const query = menuSchema.parse(input);
  if (!catalogIdSchema.safeParse(restaurantId).success) throw new AppError(404, "NOT_FOUND");
  const { rows } = await db.query<RestaurantRow>(`SELECT ${RESTAURANT_COLUMNS} FROM restaurants WHERE id = $1`, [
    restaurantId,
  ]);
  if (!rows[0]) throw new AppError(404, "NOT_FOUND");
  const { rows: dishes } = await db.query<Dish>(
    `SELECT ${DISH_COLUMNS} FROM dishes d WHERE d.restaurant_id = $1 ORDER BY d.id`,
    [restaurantId],
  );
  const { items, ...position } = paged(dishes, query.offset, query.limit);
  return { restaurant: restaurantView(rows[0]), ...position, dishes: items.map(dishView) };
}
