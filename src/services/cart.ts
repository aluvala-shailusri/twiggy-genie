import type pg from "pg";
import type { z } from "zod";
import { transaction } from "../db/pool.js";
import { AppError } from "../errors.js";
import { addToCartSchema, MAX_LINE_QUANTITY, restrictionsSchema, toPaise } from "../validation.js";
import {
  deliveryCheck,
  deliveryPoint,
  dishBlocks,
  distanceKm,
  effectiveLimits,
  etaMinutes,
  loadProfile,
  rupees,
  rupeesOrNull,
  strictestDiet,
  type Commerce,
  type Dish,
  type Limits,
  type Point,
  type Profile,
  type Queryable,
  type Restaurant,
  type Restrictions,
} from "./policy.js";

export interface Cart {
  restaurant_id: string | null;
  version: number;
  temp_diets: string[];
  temp_allergens: string[];
  temp_max_total_paise: number | null;
  /** From the user's food safety policy, which outlives the cart's own restrictions. */
  policy_diet: string | null;
  policy_allergens: string[] | null;
}

export interface Line extends Dish {
  quantity: number;
}

/** Everything that applies beside the profile: the cart's restrictions and the safety policy. */
export const restrictionsOf = (cart: Cart | undefined): Restrictions => ({
  diets: [...(cart?.temp_diets ?? []), ...(cart?.policy_diet ? [cart.policy_diet] : [])],
  allergens: [...(cart?.temp_allergens ?? []), ...(cart?.policy_allergens ?? [])],
  maxTotalPaise: cart?.temp_max_total_paise ?? null,
});

async function readCart(db: Queryable, userId: string): Promise<Cart | undefined> {
  const { rows } = await db.query<Cart>(
    `SELECT c.restaurant_id, c.version, c.temp_diets, c.temp_allergens, s.diet AS policy_diet,
            s.allergens AS policy_allergens, c.temp_max_total_paise FROM carts c LEFT JOIN safety_policies s ON s.user_id = c.user_id WHERE c.user_id = $1`,
    [userId],
  );
  return rows[0];
}

export const loadRestrictions = async (db: Queryable, userId: string) => restrictionsOf(await readCart(db, userId));

/**
 * The user's cart row, locked until the transaction ends. Every cart change and order
 * placement takes this lock first, so they run one at a time for each user.
 */
export async function lockCart(client: pg.PoolClient, userId: string): Promise<Cart> {
  await client.query("INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [userId]);
  await client.query("SELECT 1 FROM carts WHERE user_id = $1 FOR UPDATE", [userId]);
  return (await readCart(client, userId))!;
}

export async function bumpCart(client: pg.PoolClient, userId: string) {
  await client.query("UPDATE carts SET version = version + 1, updated_at = now() WHERE user_id = $1", [userId]);
}

/** Merges new restrictions into a locked cart. Nothing already there is ever relaxed. */
export async function tighten(client: pg.PoolClient, userId: string, cart: Cart, input: unknown): Promise<Cart> {
  if (input === undefined) return cart;
  const added = restrictionsSchema.parse(input);
  const profile = await loadProfile(client, userId);

  const diets = [...new Set([...cart.temp_diets, ...(added.diet ? [added.diet] : [])])].sort();
  const allergens = [...new Set([...cart.temp_allergens, ...(added.allergens ?? [])])].sort();
  let maxTotal = cart.temp_max_total_paise;
  if (added.maxTotal !== undefined) {
    const caps = [toPaise(added.maxTotal), maxTotal, profile.default_budget_paise].filter((value) => value !== null);
    maxTotal = Math.min(...caps);
  }
  const next = { ...cart, temp_diets: diets, temp_allergens: allergens, temp_max_total_paise: maxTotal };
  // Compared as stored: a restriction the policy also holds must still be saved on the cart.
  const own = (value: Cart) => JSON.stringify([value.temp_diets, value.temp_allergens, value.temp_max_total_paise]);
  if (own(next) === own(cart)) return cart;

  await client.query(
    "UPDATE carts SET temp_diets = $2, temp_allergens = $3, temp_max_total_paise = $4 WHERE user_id = $1",
    [userId, diets, allergens, maxTotal],
  );
  await bumpCart(client, userId);
  return { ...next, version: cart.version + 1 };
}

export async function loadLines(db: Queryable, userId: string, lock = false): Promise<Line[]> {
  const { rows } = await db.query<Line>(
    `SELECT d.*, i.quantity FROM cart_items i JOIN dishes d ON d.id = i.dish_id
      WHERE i.user_id = $1 ORDER BY d.id ${lock ? "FOR SHARE OF d" : ""}`,
    [userId],
  );
  return rows;
}

export const totalOf = (lines: Line[]) => lines.reduce((sum, line) => sum + line.price_paise * line.quantity, 0);

/** Every reason the cart could not be ordered right now. */
export function cartProblems(
  profile: Profile,
  limits: Limits,
  restaurant: Restaurant,
  home: Point | undefined,
  lines: Line[],
  missingCity: "UNKNOWN_CITY" | "CITY_REQUIRED" | "NOT_DELIVERABLE" = "CITY_REQUIRED",
) {
  const problems: { code: string; details?: Record<string, unknown> }[] = [];
  if (lines.some((line) => line.restaurant_id !== restaurant.id)) problems.push({ code: "CART_STALE" });
  if (!profile.diet) problems.push({ code: "PROFILE_INCOMPLETE", details: { missing: ["diet"] } });
  if (!restaurant.is_open) problems.push({ code: "RESTAURANT_CLOSED", details: { restaurantId: restaurant.id } });
  if (!home) problems.push({ code: missingCity });
  else if (home.city !== restaurant.city) problems.push({ code: "NOT_DELIVERABLE", details: { city: home.city } });
  for (const line of lines) {
    for (const code of dishBlocks(line, limits)) problems.push({ code, details: { dishId: line.id } });
  }
  const total = totalOf(lines);
  if (limits.maxTotalPaise !== null && total > limits.maxTotalPaise) {
    problems.push({ code: "BUDGET_EXCEEDED", details: { total: rupees(total), budget: rupees(limits.maxTotalPaise) } });
  }
  return problems;
}

export const cartEta = (c: Commerce, restaurant: Restaurant, home: Point, lines: Line[]) =>
  etaMinutes(Math.max(...lines.map((line) => line.prep_minutes)), distanceKm(restaurant, home), c.speedKmh);

export async function findRestaurant(db: Queryable, id: string, lock = false): Promise<Restaurant> {
  const { rows } = await db.query<Restaurant>(`SELECT * FROM restaurants WHERE id = $1 ${lock ? "FOR SHARE" : ""}`, [id]);
  if (!rows[0]) throw new AppError(404, "NOT_FOUND");
  return rows[0];
}

export const lineView = (line: { id: string; name: string; quantity: number; price_paise: number }) => ({
  dishId: line.id,
  name: line.name,
  quantity: line.quantity,
  unitPrice: rupees(line.price_paise),
  lineTotal: rupees(line.price_paise * line.quantity),
});

/** What is actually in force: the profile and the cart's restrictions together. */
export const effectiveView = (limits: Limits) => ({
  diet: strictestDiet(limits.diets),
  allergens: [...limits.allergens].sort(),
  maxTotal: rupeesOrNull(limits.maxTotalPaise),
});

/** Requested values that changed nothing because a stricter limit already applies. */
function ignoredRestrictions(requested: z.infer<typeof restrictionsSchema>, effective: ReturnType<typeof effectiveView>) {
  const ignored: { field: "diet" | "allergens" | "maxTotal"; requested: unknown; effective: unknown }[] = [];
  const note = (field: (typeof ignored)[number]["field"]) =>
    ignored.push({ field, requested: requested[field], effective: effective[field] });
  if (requested.diet !== undefined && requested.diet !== effective.diet) note("diet");
  // Allergens only accumulate, so an empty list cannot clear them.
  if (requested.allergens?.length === 0 && effective.allergens.length) note("allergens");
  if (requested.maxTotal !== undefined && effective.maxTotal !== null && requested.maxTotal > effective.maxTotal) {
    note("maxTotal");
  }
  return ignored;
}

type EffectiveView = ReturnType<typeof effectiveView>;

/**
 * Saves a request's restrictions and runs its work in one transaction. A business refusal
 * (`AppError`) undoes the work but keeps the restrictions, so they keep applying. Any other
 * failure undoes both. When restrictions were sent, success and refusal alike state what is in
 * force and which requested values were ignored.
 */
export async function restrictedTransaction<T extends { effectiveRestrictions: EffectiveView }>(
  c: Commerce,
  userId: string,
  requested: z.infer<typeof restrictionsSchema> | undefined,
  work: (client: pg.PoolClient, cart: Cart) => Promise<T>,
  /** Keeps catalog imports and profile edits out until the transaction ends. */
  holdCatalog = false,
) {
  const report = (effective: EffectiveView) => ({
    effectiveRestrictions: effective,
    ...(requested ? { ignoredRestrictions: ignoredRestrictions(requested, effective) } : {}),
  });
  const outcome = await transaction(c.db, async (client) => {
    if (holdCatalog) await client.query("SELECT pg_advisory_xact_lock_shared(724002)");
    const locked = await lockCart(client, userId);
    // After the cart lock: anything else that takes it sees this change either done or refused.
    await c.guard?.(client);
    const cart = await tighten(client, userId, locked, requested);
    await client.query("SAVEPOINT restrictions_saved");
    try {
      const result = await work(client, cart);
      return { result: { ...result, ...report(result.effectiveRestrictions) } };
    } catch (error) {
      if (!requested || !(error instanceof AppError)) throw error;
      await client.query("ROLLBACK TO SAVEPOINT restrictions_saved");
      const limits = effectiveLimits(await loadProfile(client, userId), await loadRestrictions(client, userId));
      // Returned, not thrown, so that the restrictions are committed.
      return { refusal: new AppError(error.status, error.code, { ...error.details, ...report(effectiveView(limits)) }) };
    }
  });
  if (outcome.refusal) throw outcome.refusal;
  return outcome.result;
}

export async function viewCart(c: Commerce, userId: string) {
  return transaction(c.db, async (client) => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    return readCartView(c, client, userId);
  });
}

/** The cart and its version, for confirming that a user reviewed exactly this one. */
export async function cartSnapshot(c: Commerce, client: pg.PoolClient, userId: string) {
  const { version } = await lockCart(client, userId);
  return { version, view: await readCartView(c, client, userId) };
}

async function readCartView(c: Commerce, client: pg.PoolClient, userId: string) {
  const cart = await readCart(client, userId);
  const profile = await loadProfile(client, userId);
  const limits = effectiveLimits(profile, restrictionsOf(cart));
  const lines = await loadLines(client, userId);
  const restaurant = lines.length ? await findRestaurant(client, cart!.restaurant_id!) : undefined;
  const delivery = restaurant ? (await deliveryCheck(client, profile))(restaurant.city) : undefined;
  const home = delivery?.home;
  const problems = restaurant ? cartProblems(
    profile, limits, restaurant, home ?? undefined, lines,
    delivery?.reason ?? "CITY_REQUIRED",
  ) : [];
  return {
    restaurant: restaurant ? { id: restaurant.id, name: restaurant.name, isOpen: restaurant.is_open } : null,
    items: lines.map(lineView),
    total: rupees(totalOf(lines)),
    etaMinutes: restaurant && home ? cartEta(c, restaurant, home, lines) : null,
    budget: rupeesOrNull(limits.maxTotalPaise),
    effectiveRestrictions: effectiveView(limits),
    restrictions: {
      diets: cart?.temp_diets ?? [],
      allergens: cart?.temp_allergens ?? [],
      maxTotal: rupeesOrNull(cart?.temp_max_total_paise ?? null),
    },
    warnings: problems.map(({ code, details }) => ({ code, ...details })),
  };
}

/**
 * Adds (`quantity`) or sets (`setQuantity`) one line. Raising a quantity must pass every
 * safety and budget rule; lowering or removing is always allowed.
 */
export async function addToCart(c: Commerce, userId: string, input: unknown) {
  const request = addToCartSchema.parse(input);
  const work = (client: pg.PoolClient, cart: Cart) => changeLine(c, client, userId, cart, request);
  return restrictedTransaction(c, userId, request.restrictions, work, true);
}

async function changeLine(
  c: Commerce,
  client: pg.PoolClient,
  userId: string,
  cart: Cart,
  request: z.infer<typeof addToCartSchema>,
) {
  const profile = await loadProfile(client, userId, true);
  const lines = await loadLines(client, userId);
  const current = lines.find((line) => line.id === request.dishId);
  const before = current?.quantity ?? 0;
  const after = request.setQuantity ?? before + request.quantity!;

  const { rows } = await client.query<Dish>("SELECT * FROM dishes WHERE id = $1", [request.dishId]);
  const dish = rows[0];
  if (!dish) throw new AppError(404, "NOT_FOUND");
  if (after === before) return readCartView(c, client, userId);
  if (after > MAX_LINE_QUANTITY) throw new AppError(422, "INVALID_QUANTITY", { max: MAX_LINE_QUANTITY });

  let kept = lines.filter((line) => line.id !== dish.id);
  if (after > before) {
    if (lines.some((line) => line.restaurant_id !== cart.restaurant_id) && !request.replaceCart) {
      throw new AppError(409, "CART_STALE");
    }
    const limits = effectiveLimits(profile, restrictionsOf(cart));
    const restaurant = await findRestaurant(client, dish.restaurant_id);
    const home = await deliveryPoint(client, profile);
    const switching = lines.length > 0 && (cart.restaurant_id !== dish.restaurant_id ||
      lines.some((line) => line.restaurant_id !== cart.restaurant_id));
    // Judged on the dish being added; problems with other lines surface at preview.
    const added: Line = { ...dish, quantity: after };
    const problem = cartProblems(profile, limits, restaurant, home, [added]).find((p) => p.code !== "BUDGET_EXCEEDED");
    if (problem) throw new AppError(problem.code === "PROFILE_INCOMPLETE" ? 422 : 409, problem.code, problem.details);
    if (switching && !request.replaceCart) {
      throw new AppError(409, "DIFFERENT_RESTAURANT", { restaurantId: cart.restaurant_id });
    }
    if (switching) kept = [];
    const total = totalOf([...kept, added]);
    if (limits.maxTotalPaise !== null && total > limits.maxTotalPaise) {
      throw new AppError(409, "BUDGET_EXCEEDED", { total: rupees(total), budget: rupees(limits.maxTotalPaise) });
    }
    await c.changeGuard?.(client, "increase");
    if (switching) await client.query("DELETE FROM cart_items WHERE user_id = $1", [userId]);
    await client.query(
      `INSERT INTO cart_items (user_id, dish_id, quantity) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
      [userId, dish.id, after],
    );
    await client.query("UPDATE carts SET restaurant_id = $2 WHERE user_id = $1", [userId, dish.restaurant_id]);
  } else if (after === 0) {
    await c.changeGuard?.(client, "reduce");
    await client.query("DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2", [userId, dish.id]);
    if (!kept.length) await client.query("UPDATE carts SET restaurant_id = NULL WHERE user_id = $1", [userId]);
  } else {
    await c.changeGuard?.(client, "reduce");
    await client.query("UPDATE cart_items SET quantity = $3 WHERE user_id = $1 AND dish_id = $2", [userId, dish.id, after]);
  }
  await bumpCart(client, userId);
  return readCartView(c, client, userId);
}

/** Empties a locked cart and ends its restrictions. */
export async function resetCart(client: pg.PoolClient, userId: string) {
  await client.query("DELETE FROM cart_items WHERE user_id = $1", [userId]);
  await client.query(
    `UPDATE carts SET restaurant_id = NULL, temp_diets = '{}', temp_allergens = '{}', temp_max_total_paise = NULL
      WHERE user_id = $1`,
    [userId],
  );
  await bumpCart(client, userId);
}

/** The user's own "start over". Not one of the agent tools. */
export async function clearCart(c: Commerce, userId: string) {
  await transaction(c.db, async (client) => {
    await lockCart(client, userId);
    await resetCart(client, userId);
  });
}
