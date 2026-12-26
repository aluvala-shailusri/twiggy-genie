/**
 * Client for the anonymous catalog, `GET /api/public/restaurants`. Everything it returns is text
 * from outside, so each field is checked and copied; nothing from the response is trusted
 * as markup, and React only ever renders it as text.
 */
import type { Dish, DietFilter, Restaurant } from "../food/types";

export const PAGE_SIZE = 12;

export interface Query {
  city: string;
  q: string;
  cuisine: string | null;
  diet: DietFilter | null;
  maxDishPrice: number | null;
  minRating: number | null;
  offset: number;
}

export interface Listing {
  restaurant: Restaurant;
  matchingDishCount: number;
  dishes: Dish[];
}

export interface Page {
  city: string;
  total: number;
  nextOffset: number | null;
  offset: number;
  listings: Listing[];
}

export type FailureKind = "not_found" | "invalid" | "unknown_city" | "rate_limited" | "network" | "server" | "bad_response";

export class CatalogError extends Error {
  override name = "CatalogError";
  constructor(
    readonly kind: FailureKind,
    readonly retryAfterSeconds?: number,
  ) {
    super(kind);
  }
}

export function toSearchParams(query: Query): URLSearchParams {
  const params = new URLSearchParams({ city: query.city, limit: String(PAGE_SIZE), offset: String(query.offset) });
  const q = query.q.trim();
  if (q) params.set("q", q);
  if (query.cuisine) params.set("cuisine", query.cuisine);
  if (query.diet) params.set("diet", query.diet);
  if (query.maxDishPrice !== null) params.set("maxDishPrice", String(query.maxDishPrice));
  if (query.minRating !== null) params.set("minRating", String(query.minRating));
  return params;
}

async function getJson(url: string, signal?: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { signal, credentials: "omit", headers: { accept: "application/json" } });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new CatalogError("network");
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failure(response, body);
  return body;
}

export async function fetchRestaurants(query: Query, signal?: AbortSignal): Promise<Page> {
  const page = parsePage(await getJson(`/api/public/restaurants?${toSearchParams(query)}`, signal), query.offset);
  if (!page) throw new CatalogError("bad_response");
  return page;
}

export const MENU_PAGE_SIZE = 24;
/** The longest id the API accepts. */
export const MAX_ID_LENGTH = 20;

export interface Menu {
  restaurant: Restaurant;
  total: number;
  nextOffset: number | null;
  offset: number;
  dishes: Dish[];
}

export async function fetchMenu(id: string, offset: number, signal?: AbortSignal): Promise<Menu> {
  if (!id || id.length > MAX_ID_LENGTH) throw new CatalogError("not_found");
  const params = new URLSearchParams({ limit: String(MENU_PAGE_SIZE), offset: String(offset) });
  const menu = parseMenu(await getJson(`/api/public/restaurants/${encodeURIComponent(id)}/menu?${params}`, signal), offset);
  if (!menu) throw new CatalogError("bad_response");
  return menu;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function failure(response: Response, body: unknown): CatalogError {
  const code = record(body)?.error;
  if (response.status === 429) {
    const seconds = Number(record(body)?.retryAfterSeconds ?? response.headers.get("retry-after"));
    return new CatalogError("rate_limited", Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined);
  }
  if (response.status === 404) return new CatalogError("not_found");
  if (response.status === 422 && code === "UNKNOWN_CITY") return new CatalogError("unknown_city");
  if (response.status === 400 || response.status === 422) return new CatalogError("invalid");
  return new CatalogError("server");
}

/** One short line: control and direction characters removed, however the text was stored. */
const text = (value: unknown, max = 80): string | null =>
  typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, max) || null : null;
const num = (value: unknown, min: number, max: number): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : null;

function parseDish(value: unknown): Dish | null {
  const raw = record(value);
  if (!raw) return null;
  const id = text(raw.id, 64);
  const name = text(raw.name);
  const price = num(raw.price, 0, 1_000_000);
  const rating = num(raw.rating, 0, 5);
  const spiceLevel = num(raw.spiceLevel, 0, 5);
  const prepMinutes = num(raw.prepMinutes, 0, 1000);
  const vegType = raw.vegType === "veg" || raw.vegType === "egg" || raw.vegType === "nonveg" ? raw.vegType : null;
  if (!id || !name || price === null || rating === null || spiceLevel === null || prepMinutes === null || !vegType) {
    return null;
  }
  const allergens =
    Array.isArray(raw.allergens) && raw.allergens.every((item) => typeof item === "string")
      ? (raw.allergens as string[]).map((item) => text(item, 30) ?? "").filter(Boolean)
      : null;
  if (typeof raw.jainFriendly !== "boolean") return null;
  return { id, name, price, vegType, jainFriendly: raw.jainFriendly, spiceLevel, allergens, prepMinutes, rating };
}

function parseRestaurant(raw: Record<string, unknown>): Restaurant | null {
  const id = text(raw.id, 64);
  const name = text(raw.name);
  const city = text(raw.city);
  const cuisine = text(raw.cuisine, 40);
  const rating = num(raw.rating, 0, 5);
  const priceBand = num(raw.priceBand, 1, 3);
  if (!id || !name || !city || !cuisine || rating === null || priceBand === null || typeof raw.isOpen !== "boolean") {
    return null;
  }
  const hours = typeof raw.openHours === "string" && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(raw.openHours) ? raw.openHours : null;
  return { id, name, city, cuisine, rating, isOpen: raw.isOpen, priceBand, openHours: hours };
}

export function parsePage(body: unknown, offset: number): Page | null {
  const raw = record(body);
  if (!raw || !Array.isArray(raw.restaurants)) return null;
  const city = text(raw.city);
  const total = num(raw.total, 0, 1_000_000);
  const nextOffset = raw.nextOffset === null ? null : num(raw.nextOffset, 0, 1_000_000);
  if (!city || total === null || (raw.nextOffset !== null && nextOffset === null)) return null;

  const listings: Listing[] = [];
  for (const item of raw.restaurants) {
    const entry = record(item);
    const restaurant = entry && parseRestaurant(entry);
    const count = entry && num(entry.matchingDishCount, 0, 1_000_000);
    if (!entry || !restaurant || count === null || !Array.isArray(entry.dishes)) return null;
    const dishes = entry.dishes.map(parseDish).filter((dish): dish is Dish => dish !== null);
    listings.push({ restaurant, matchingDishCount: count, dishes });
  }
  return { city, total, nextOffset, offset, listings };
}

export function parseMenu(body: unknown, offset: number): Menu | null {
  const raw = record(body);
  const restaurantRaw = record(raw?.restaurant);
  const restaurant = restaurantRaw && parseRestaurant(restaurantRaw);
  const total = raw && num(raw.total, 0, 1_000_000);
  const nextOffset = raw?.nextOffset === null ? null : num(raw?.nextOffset, 0, 1_000_000);
  if (!raw || !restaurant || total === null || (raw.nextOffset !== null && nextOffset === null)) return null;
  if (!Array.isArray(raw.dishes)) return null;
  const dishes = raw.dishes.map(parseDish);
  // A dish that breaks the contract makes the whole page untrustworthy, rather than a smaller menu.
  if (dishes.some((dish) => dish === null)) return null;
  return { restaurant, total, nextOffset, offset, dishes: dishes as Dish[] };
}
