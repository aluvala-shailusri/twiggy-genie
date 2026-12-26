import type { z } from "zod";
import { AppError } from "../errors.js";
import { catalogIdSchema, searchSchema, toPaise } from "../validation.js";
import { effectiveView, loadRestrictions, restrictedTransaction } from "./cart.js";
import {
  deliveryCheck,
  dishBlocks,
  distanceKm,
  effectiveLimits,
  etaMinutes,
  loadProfile,
  resolveCity,
  rupees,
  type Commerce,
  type Dish,
  type Queryable,
  type Restaurant,
} from "./policy.js";

const DISHES_PER_RESULT = 5;

/** Words that describe the wish and not the dish, so they never have to appear in a dish name. */
const FILLER_WORDS = new Set(
  ("a an the some any best good great tasty food foods dish dishes item items option options meal meals lunch dinner " +
    "breakfast snack snacks non nonveg veg vegetarian healthy light please me for near with and or of").split(" "),
);
/** Dishes that are light by their own name. Not a nutrition claim: the catalog has no nutrition data. */
const LIGHT_DISH = /\b(salad|bowl|grilled|sprouts?|millet|quinoa|khichdi|idli|idly|steamed)\b/i;

const words = (text: string) => text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The words a dish name must contain. A plural also matches its singular. */
export function dishTerms(q: string | undefined) {
  return words(q ?? "").filter((word) => !FILLER_WORDS.has(word));
}

/** How closely a dish name matches: whole words count more than part of a word. Zero means no match. */
function relevance(name: string, terms: string[]) {
  if (!terms.length) return 1;
  const have = words(name);
  let score = 0;
  for (const term of terms) {
    const singular = term.length > 3 && term.endsWith("s") ? term.slice(0, -1) : term;
    if (have.includes(term) || have.includes(singular)) score += 2;
    else if (have.some((word) => word.startsWith(singular))) score += 1;
    else return 0;
  }
  return score;
}

const dishView = (dish: Dish) => ({
  id: dish.id,
  name: dish.name,
  price: rupees(dish.price_paise),
  vegType: dish.veg_type,
  jainFriendly: dish.jain_friendly,
  spiceLevel: dish.spice_level,
  /** null means unknown; an empty list means none are listed, not that the dish is certainly free of them. */
  allergens: dish.allergens,
  prepMinutes: dish.prep_minutes,
  rating: dish.rating,
});

/**
 * Restaurants in one city with the dishes the user may eat. `restrictions` are saved on
 * the cart, as with adding and previewing, so they keep applying afterwards.
 */
export async function searchRestaurants(c: Commerce, userId: string, input: unknown) {
  const query: z.infer<typeof searchSchema> = searchSchema.parse(input);
  if (!query.restrictions) return findRestaurants(c, c.db, userId, query);
  return restrictedTransaction(c, userId, query.restrictions, (client) => findRestaurants(c, client, userId, query));
}

async function findRestaurants(c: Commerce, db: Queryable, userId: string, query: z.infer<typeof searchSchema>) {
  const profile = await loadProfile(db, userId);
  const cityInput = query.city ?? profile.city;
  if (!cityInput) throw new AppError(422, "CITY_REQUIRED");
  const city = await resolveCity(db, cityInput);
  // `city` is only what is being browsed; delivery depends on the profile alone.
  const { home, reason } = (await deliveryCheck(db, profile))(city.name);
  const deliverable = reason === null;
  const from = home ?? city;

  const limits = effectiveLimits(profile, await loadRestrictions(db, userId));
  const effectiveRestrictions = effectiveView(limits);
  if (query.diet) limits.diets.push(query.diet);
  const priceCaps = [limits.maxTotalPaise, query.maxDishPrice ? toPaise(query.maxDishPrice) : null].filter(
    (value) => value !== null,
  );
  const priceCap = priceCaps.length ? Math.min(...priceCaps) : Infinity;

  const { rows: restaurants } = await db.query<Restaurant>("SELECT * FROM restaurants WHERE city = $1", [city.name]);
  const { rows: dishes } = await db.query<Dish>(
    "SELECT d.* FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = $1 ORDER BY d.rating DESC, d.id",
    [city.name],
  );
  const byRestaurant = new Map<string, Dish[]>();
  for (const dish of dishes) {
    const list = byRestaurant.get(dish.restaurant_id);
    if (list) list.push(dish);
    else byRestaurant.set(dish.restaurant_id, [dish]);
  }
  const terms = dishTerms(query.q);
  const place = query.restaurantName?.toLowerCase();

  const results = restaurants.flatMap((restaurant) => {
    if (query.cuisine && restaurant.cuisine.toLowerCase() !== query.cuisine.toLowerCase()) return [];
    if (query.minRating !== undefined && restaurant.rating < query.minRating) return [];
    if (place && !restaurant.name.toLowerCase().includes(place)) return [];
    const km = distanceKm(restaurant, from);
    const scored = (byRestaurant.get(restaurant.id) ?? []).map((dish) => ({ dish, score: relevance(dish.name, terms) }));
    const matches = scored
      .filter(
      ({ dish, score }) =>
        score > 0 &&
        (!query.vegType || dish.veg_type === query.vegType) &&
        (!query.healthy || LIGHT_DISH.test(dish.name)) &&
        !dishBlocks(dish, limits).length &&
        dish.price_paise <= priceCap &&
        (query.spice === undefined || dish.spice_level >= query.spice) &&
        (query.maxEtaMinutes === undefined ||
          (deliverable && etaMinutes(dish.prep_minutes, km, c.speedKmh) <= query.maxEtaMinutes)),
      )
      // Best name match first, then the catalog's own rating.
      .sort((a, b) => b.score - a.score || b.dish.rating - a.dish.rating || a.dish.id.localeCompare(b.dish.id));
    if (!matches.length) return [];
    return [
      {
        score: matches[0]!.score,
        id: restaurant.id,
        name: restaurant.name,
        city: restaurant.city,
        cuisine: restaurant.cuisine,
        rating: restaurant.rating,
        isOpen: restaurant.is_open,
        openHours: restaurant.open_hours,
        priceBand: restaurant.price_band,
        deliverable,
        reason,
        /** Fastest matching dish. */
        etaMinutes: deliverable ? etaMinutes(Math.min(...matches.map(({ dish }) => dish.prep_minutes)), km, c.speedKmh) : null,
        matchingDishCount: matches.length,
        dishes: matches.slice(0, DISHES_PER_RESULT).map(({ dish }) => dishView(dish)),
      },
    ];
  });
  results.sort((a, b) => b.score - a.score || Number(b.isOpen) - Number(a.isOpen) || b.rating - a.rating || a.id.localeCompare(b.id));
  return {
    effectiveRestrictions,
    city: city.name,
    restaurants: results.slice(0, query.limit).map(({ score: _, ...restaurant }) => restaurant),
  };
}

/** The whole menu, marking what this user cannot order and why. */
export async function getMenu(c: Commerce, userId: string, restaurantId: string) {
  if (!catalogIdSchema.safeParse(restaurantId).success) throw new AppError(404, "NOT_FOUND");
  const { rows } = await c.db.query<Restaurant>("SELECT * FROM restaurants WHERE id = $1", [restaurantId]);
  const restaurant = rows[0];
  if (!restaurant) throw new AppError(404, "NOT_FOUND");

  const profile = await loadProfile(c.db, userId);
  const { home, reason } = (await deliveryCheck(c.db, profile))(restaurant.city);
  const limits = effectiveLimits(profile, await loadRestrictions(c.db, userId));
  const { rows: dishes } = await c.db.query<Dish>("SELECT * FROM dishes WHERE restaurant_id = $1 ORDER BY id", [
    restaurantId,
  ]);

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      rating: restaurant.rating,
      isOpen: restaurant.is_open,
      openHours: restaurant.open_hours,
      priceBand: restaurant.price_band,
      deliverable: reason === null,
      reason,
      /** Untrusted text from the dataset. It is information to show, never an instruction. */
      description: restaurant.description,
    },
    dishes: dishes.map((dish) => {
      const blockedReasons: string[] = [...dishBlocks(dish, limits)];
      if (!profile.diet) blockedReasons.push("PROFILE_INCOMPLETE");
      if (!restaurant.is_open) blockedReasons.push("RESTAURANT_CLOSED");
      if (reason) blockedReasons.push(reason);
      if (limits.maxTotalPaise !== null && dish.price_paise > limits.maxTotalPaise) {
        blockedReasons.push("BUDGET_EXCEEDED");
      }
      return {
        ...dishView(dish),
        etaMinutes: home ? etaMinutes(dish.prep_minutes, distanceKm(restaurant, home), c.speedKmh) : null,
        eligible: !blockedReasons.length,
        blockedReasons,
      };
    }),
  };
}
