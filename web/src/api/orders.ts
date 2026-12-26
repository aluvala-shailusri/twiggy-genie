import { HttpError, line, number, record, request } from "./http";

export const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type Status = (typeof STATUSES)[number] | "CANCELLED";
const ALL: readonly string[] = [...STATUSES, "CANCELLED"];

export interface OrderLine {
  dishId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface Preview {
  /** The single-use token that placing the order must quote. */
  confirmationId: string;
  restaurant: { id: string; name: string };
  items: OrderLine[];
  total: number;
  etaMinutes: number;
  address: string | null;
  expiresAt: string;
  /** The server's own judgement that a second agreement is needed. It is never recomputed here. */
  requiresExtraConfirmation: boolean;
  effective: { diet: string | null; allergens: string[]; maxTotal: number | null };
}

export interface Order {
  orderId: string;
  restaurant: { id: string; name: string };
  status: Status;
  items: OrderLine[];
  total: number;
  etaMinutes: number;
  address: string | null;
  placedAt: string;
  timeline: { status: Status; at: string }[];
}

/** The backend's own order id format (a UUID, as `z.uuid()` accepts it): anything else is not an order id. */
const ORDER_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
export const isOrderId = (value: unknown): value is string => typeof value === "string" && ORDER_ID.test(value);

const bad = () => new HttpError(200, "BAD_RESPONSE");

function parseLine(item: unknown): OrderLine {
  const r = record(item);
  const dishId = line(r?.dishId, 64);
  const name = line(r?.name);
  const quantity = number(r?.quantity, 1, 1000);
  const unitPrice = number(r?.unitPrice, 0, 1_000_000);
  const lineTotal = number(r?.lineTotal, 0, 100_000_000);
  if (!dishId || !name || quantity === null || !Number.isInteger(quantity) || unitPrice === null || lineTotal === null) throw bad();
  return { dishId, name, quantity, unitPrice, lineTotal };
}

const date = (value: unknown): string => {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw bad();
  return value;
};
const status = (value: unknown): Status => {
  if (typeof value !== "string" || !ALL.includes(value)) throw bad();
  return value as Status;
};
const place = (value: unknown) => {
  const r = record(value);
  const id = line(r?.id, 64);
  const name = line(r?.name);
  if (!id || !name) throw bad();
  return { id, name };
};
const address = (value: unknown) => (value === null ? null : typeof value === "string" ? line(value, 500) : (() => { throw bad(); })());

export function parseOrder(value: unknown): Order {
  const r = record(value);
  const orderId = r && isOrderId(r.orderId) ? r.orderId : null;
  const total = number(r?.total, 0, 100_000_000);
  const eta = number(r?.etaMinutes, 0, 100_000);
  if (!r || !orderId || total === null || eta === null || !Array.isArray(r.items) || !Array.isArray(r.timeline)) throw bad();
  return {
    orderId,
    restaurant: place(r.restaurant),
    status: status(r.status),
    items: r.items.map(parseLine),
    total,
    etaMinutes: eta,
    address: address(r.address),
    placedAt: date(r.placedAt),
    timeline: r.timeline.map((event) => {
      const e = record(event);
      return { status: status(e?.status), at: date(e?.at) };
    }),
  };
}

/** Totals above this (in paise, ₹2,000) need the extra confirmation, as the backend decides. Exactly ₹2,000 does not. */
const HIGH_VALUE_PAISE = 200_000;

export function parsePreview(value: unknown): Preview {
  const r = record(value);
  const id = line(r?.confirmationId, 64);
  const total = number(r?.total, 0, 100_000_000);
  const eta = number(r?.etaMinutes, 0, 100_000);
  const eff = record(r?.effectiveRestrictions);
  const allergens = Array.isArray(eff?.allergens) && eff.allergens.every((a) => typeof a === "string") ? (eff.allergens as string[]).map((a) => line(a, 30) ?? "").filter(Boolean) : null;
  const maxTotal = eff?.maxTotal === null ? null : number(eff?.maxTotal, 0, 100_000_000);
  if (!r || !id || total === null || eta === null || !Array.isArray(r.items) || !r.items.length || typeof r.requiresExtraConfirmation !== "boolean" || !eff || !allergens || (eff.maxTotal !== null && maxTotal === null) || !(eff.diet === null || typeof eff.diet === "string")) {
    throw bad();
  }
  // Above this total the server always asks for a second agreement; a preview that doesn't is not trusted.
  if (Math.round(total * 100) > HIGH_VALUE_PAISE && r.requiresExtraConfirmation !== true) throw bad();
  return {
    confirmationId: id,
    restaurant: place(r.restaurant),
    items: r.items.map(parseLine),
    total,
    etaMinutes: eta,
    address: address(r.address),
    expiresAt: date(r.expiresAt),
    requiresExtraConfirmation: r.requiresExtraConfirmation,
    effective: { diet: eff.diet === null ? null : line(eff.diet, 20), allergens, maxTotal },
  };
}

/** Prices the current cart and returns a single-use confirmation. Nothing is ordered by this. */
export const previewOrder = async () => parsePreview(await request("POST", "/orders/preview", {}));

/** Quotes the confirmation. Repeating it is safe: the server answers with the same order or says it was used. */
export const placeOrder = async (confirmationId: string) => parseOrder(record(await request("POST", "/orders", { confirmationId }))?.order);

export const listOrders = async (): Promise<Order[]> => {
  const orders = record(await request("GET", "/orders"))?.orders;
  if (!Array.isArray(orders)) throw bad();
  return orders.map(parseOrder);
};

/** An id that is not a UUID names no order: it is answered locally as "not found" and never sent. */
export const getOrder = async (id: string) => {
  if (!isOrderId(id)) throw new HttpError(404, "NOT_FOUND");
  const order = parseOrder(record(await request("GET", `/orders/${id}`))?.order);
  if (order.orderId.toLowerCase() !== id.toLowerCase()) throw bad();
  return order;
};
/** A cancellation is only ever sent for a well-formed order id, and the answer must be for that same order. */
export const cancelOrder = async (id: string) => {
  if (!isOrderId(id)) throw new HttpError(404, "NOT_FOUND");
  const order = parseOrder(record(await request("POST", `/orders/${id}/cancel`, {}))?.order);
  // A cancellation that answers with any other status is not a cancellation: it is treated as no usable answer.
  if (order.orderId.toLowerCase() !== id.toLowerCase() || order.status !== "CANCELLED") throw bad();
  return order;
};

/** The comparison that decides whether what a person reviewed is what a new review shows. */
export const previewSignature = (p: Preview) => JSON.stringify([p.restaurant.id, p.items.map((i) => [i.dishId, i.quantity, i.unitPrice]), p.total, p.etaMinutes]);
