import type pg from "pg";
import { transaction } from "../db/pool.js";
import { AppError } from "../errors.js";
import { idSchema, placeOrderSchema, previewSchema } from "../validation.js";
import {
  applyRestrictions,
  cartEta,
  cartProblems,
  effectiveView,
  findRestaurant,
  lineView,
  loadLines,
  lockCart,
  reportingRestrictions,
  resetCart,
  restrictionsOf,
  tighten,
  totalOf,
  type Cart,
  type Line,
} from "./cart.js";
import {
  deliveryPoint,
  effectiveLimits,
  HIGH_VALUE_PAISE,
  loadProfile,
  rupees,
  type Commerce,
} from "./policy.js";

export const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type OrderStatus = (typeof STATUSES)[number] | "CANCELLED";
const CANCELLABLE = new Set<OrderStatus>(["PLACED", "ACCEPTED", "PREPARING"]);
const ORDER_LIST_LIMIT = 20;

const snapshot = (lines: Line[]) =>
  lines.map(({ id, name, quantity, price_paise }) => ({ id, name, quantity, price_paise }));

/** The locked cart's contents, checked against every rule. Throws the first violation. */
async function checkout(c: Commerce, client: pg.PoolClient, userId: string, cart: Cart) {
  const restaurantId = cart.restaurant_id;
  const profile = await loadProfile(client, userId, true);
  if (!restaurantId) throw new AppError(409, "EMPTY_CART");
  const restaurant = await findRestaurant(client, restaurantId, true);
  const lines = await loadLines(client, userId, true);
  if (!lines.length) throw new AppError(409, "EMPTY_CART");

  const home = await deliveryPoint(client, profile);
  const problem = cartProblems(profile, effectiveLimits(profile, restrictionsOf(cart)), restaurant, home, lines)[0];
  if (problem) throw new AppError(problem.code === "PROFILE_INCOMPLETE" ? 422 : 409, problem.code, problem.details);
  return { profile, restaurant, lines, home, total: totalOf(lines), eta: cartEta(c, restaurant, home, lines) };
}

/**
 * Prices the cart and issues a confirmation valid for ten minutes. A caller must show
 * this to the user and get their agreement before placing the order, and a second
 * agreement when `requiresExtraConfirmation` is true.
 */
export async function previewOrder(c: Commerce, userId: string, input: unknown = {}) {
  const { restrictions } = previewSchema.parse(input);
  await applyRestrictions(c, userId, restrictions);
  return reportingRestrictions(c, userId, restrictions, () => confirmCart(c, userId, restrictions));
}

async function confirmCart(c: Commerce, userId: string, restrictions: unknown) {
  return transaction(c.db, async (client) => {
    // Applied again under this lock: an order placed in between would have reset them.
    const cart = await tighten(client, userId, await lockCart(client, userId), restrictions);
    const { profile, restaurant, lines, total, eta } = await checkout(c, client, userId, cart);
    const expiresAt = new Date(c.now().getTime() + c.confirmationTtlMs);
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO order_confirmations
         (user_id, restaurant_id, cart_version, profile_version, items, total_paise, eta_minutes, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [userId, restaurant.id, cart.version, profile.version, JSON.stringify(snapshot(lines)), total, eta, expiresAt],
    );
    const confirmationId = rows[0]!.id;
    return {
      effectiveRestrictions: effectiveView(effectiveLimits(profile, restrictionsOf(cart))),
      confirmationId,
      previewId: confirmationId,
      restaurant: { id: restaurant.id, name: restaurant.name },
      items: lines.map(lineView),
      total: rupees(total),
      etaMinutes: eta,
      address: profile.address,
      expiresAt,
      requiresExtraConfirmation: total > HIGH_VALUE_PAISE,
    };
  });
}

interface Confirmation {
  cart_version: number;
  profile_version: number;
  items: ReturnType<typeof snapshot>;
  eta_minutes: number;
  expires_at: Date;
  consumed_at: Date | null;
}

/** Turns one unused, current confirmation into one order. */
export async function placeOrder(c: Commerce, userId: string, input: unknown) {
  const { confirmationId } = placeOrderSchema.parse(input);
  if (!idSchema.safeParse(confirmationId).success) throw new AppError(404, "NOT_FOUND");

  const orderId = await transaction(c.db, async (client) => {
    // Cart first: a second request for the same user waits here, then sees the first one's work.
    const cart = await lockCart(client, userId);
    const { rows } = await client.query<Confirmation>(
      `SELECT cart_version, profile_version, items, eta_minutes, expires_at, consumed_at
         FROM order_confirmations WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [confirmationId, userId],
    );
    const confirmation = rows[0];
    if (!confirmation) throw new AppError(404, "NOT_FOUND");
    if (confirmation.consumed_at) {
      const existing = await client.query<{ id: string }>(
        "SELECT id FROM orders WHERE confirmation_id = $1 AND user_id = $2",
        [confirmationId, userId],
      );
      throw new AppError(409, "CONFIRMATION_USED", { orderId: existing.rows[0]?.id });
    }
    const now = c.now();
    if (confirmation.expires_at <= now) throw new AppError(409, "CONFIRMATION_EXPIRED");
    const { version } = await loadProfile(client, userId, true);
    if (cart.version !== confirmation.cart_version || version !== confirmation.profile_version) {
      throw new AppError(409, "CONFIRMATION_STALE");
    }

    const { profile, restaurant, lines, home, total, eta } = await checkout(c, client, userId, cart);
    if (eta !== confirmation.eta_minutes) throw new AppError(409, "CONFIRMATION_STALE");
    // The user agreed to these exact lines and prices.
    const prices = (items: ReturnType<typeof snapshot>) =>
      items.map((item) => `${item.id}:${item.quantity}:${item.price_paise}`).join();
    if (prices(snapshot(lines)) !== prices(confirmation.items)) throw new AppError(409, "CONFIRMATION_STALE");

    const order = await client.query<{ id: string }>(
      `INSERT INTO orders (user_id, confirmation_id, restaurant_id, restaurant_name, status, total_paise,
                           eta_minutes, address, city, lat, lng, placed_at, simulation_speed)
       VALUES ($1, $2, $3, $4, 'PLACED', $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [userId, confirmationId, restaurant.id, restaurant.name, total, confirmation.eta_minutes,
        profile.address, home.city, home.lat, home.lng, now, c.simulationSpeed],
    );
    const id = order.rows[0]!.id;
    for (const line of lines) {
      await client.query(
        `INSERT INTO order_items (order_id, dish_id, name, veg_type, jain_friendly, allergens, quantity, unit_price_paise)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, line.id, line.name, line.veg_type, line.jain_friendly, line.allergens, line.quantity, line.price_paise],
      );
    }
    await client.query("INSERT INTO order_status_events (order_id, status, occurred_at) VALUES ($1, 'PLACED', $2)", [id, now]);
    await client.query("UPDATE order_confirmations SET consumed_at = $2 WHERE id = $1", [confirmationId, now]);
    await resetCart(client, userId);
    return id;
  });
  return trackOrder(c, userId, orderId);
}

/**
 * Locks the caller's order and records the status changes that are due. The clock is read once,
 * after the lock is held; the returned time is the effective time of the whole operation, and
 * anything the caller records under the same lock must use it.
 */
async function lockAndAdvance(c: Commerce, client: pg.PoolClient, userId: string, orderId: string) {
  if (!idSchema.safeParse(orderId).success) throw new AppError(404, "NOT_FOUND");
  const { rows } = await client.query<{ status: OrderStatus; placed_at: Date; eta_minutes: number; simulation_speed: number }>(
    "SELECT status, placed_at, eta_minutes, simulation_speed FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE",
    [orderId, userId],
  );
  const order = rows[0];
  if (!order) throw new AppError(404, "NOT_FOUND");
  const now = c.now();
  if (order.status === "CANCELLED") return { status: order.status, now };

  // The steps divide the ETA evenly, so DELIVERED falls exactly on it.
  const stepMs = (order.eta_minutes * 60_000) / (STATUSES.length - 1) / order.simulation_speed;
  let status: OrderStatus = order.status;
  for (let step = STATUSES.indexOf(order.status) + 1; step < STATUSES.length; step++) {
    const at = order.placed_at.getTime() + Math.round(step * stepMs);
    if (at > now.getTime()) break;
    status = STATUSES[step]!;
    await client.query("INSERT INTO order_status_events (order_id, status, occurred_at) VALUES ($1, $2, $3)", [
      orderId,
      status,
      new Date(at),
    ]);
  }
  if (status !== order.status) await client.query("UPDATE orders SET status = $2 WHERE id = $1", [orderId, status]);
  return { status, now };
}

async function readOrder(client: pg.PoolClient, orderId: string) {
  const { rows } = await client.query(
    `SELECT id, restaurant_id, restaurant_name, status, total_paise, eta_minutes, address, placed_at
       FROM orders WHERE id = $1`,
    [orderId],
  );
  const order = rows[0];
  const items = await client.query(
    "SELECT dish_id AS id, name, quantity, unit_price_paise AS price_paise FROM order_items WHERE order_id = $1 ORDER BY dish_id",
    [orderId],
  );
  const timeline = await client.query<{ status: OrderStatus; at: Date }>(
    // Lifecycle order breaks ties between equal timestamps.
    "SELECT status, occurred_at AS at FROM order_status_events WHERE order_id = $1 ORDER BY occurred_at, array_position($2::text[], status)",
    [orderId, [...STATUSES, "CANCELLED"]],
  );
  return {
    orderId: order.id as string,
    restaurant: { id: order.restaurant_id as string, name: order.restaurant_name as string },
    status: order.status as OrderStatus,
    items: items.rows.map(lineView),
    total: rupees(order.total_paise),
    etaMinutes: order.eta_minutes as number,
    address: order.address as string | null,
    placedAt: order.placed_at as Date,
    timeline: timeline.rows,
  };
}

export async function trackOrder(c: Commerce, userId: string, orderId: string) {
  return transaction(c.db, async (client) => {
    await lockAndAdvance(c, client, userId, orderId);
    return readOrder(client, orderId);
  });
}

export async function listOrders(c: Commerce, userId: string) {
  const { rows } = await c.db.query<{ id: string }>(
    "SELECT id FROM orders WHERE user_id = $1 ORDER BY placed_at DESC, id LIMIT $2",
    [userId, ORDER_LIST_LIMIT],
  );
  const orders = [];
  for (const { id } of rows) orders.push(await trackOrder(c, userId, id));
  return orders;
}

/** Allowed until the order is out for delivery. Cancelling twice changes nothing. */
export async function cancelOrder(c: Commerce, userId: string, orderId: string) {
  const result = await transaction(c.db, async (client) => {
    const { status, now } = await lockAndAdvance(c, client, userId, orderId);
    // Returned, not thrown, so the status changes recorded above are still committed.
    if (status !== "CANCELLED" && !CANCELLABLE.has(status)) return { refused: status };
    if (status !== "CANCELLED") {
      await client.query("UPDATE orders SET status = 'CANCELLED' WHERE id = $1", [orderId]);
      await client.query("INSERT INTO order_status_events (order_id, status, occurred_at) VALUES ($1, 'CANCELLED', $2)", [
        orderId,
        now,
      ]);
    }
    return { order: await readOrder(client, orderId) };
  });
  if (!result.order) throw new AppError(409, "NOT_CANCELLABLE", { status: result.refused });
  return result.order;
}
