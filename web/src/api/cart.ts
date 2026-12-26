import { HttpError, line, number, record, request } from "./http";

export interface CartLine {
  dishId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

/** A problem the server found with the cart as it stands. `code` is its identifier; the rest is detail. */
export interface Warning {
  code: string;
  dishId?: string;
}

export interface Cart {
  restaurant: { id: string; name: string; isOpen: boolean } | null;
  items: CartLine[];
  /** The server's figures. Nothing here is added up on the client. */
  total: number;
  etaMinutes: number | null;
  budget: number | null;
  /** What is in force: the profile, the cart's own limits and the safety policy together. */
  effective: { diet: string | null; allergens: string[]; maxTotal: number | null };
  /** Limits held by this cart alone, which clearing the cart ends. */
  temporary: { diets: string[]; allergens: string[]; maxTotal: number | null };
  warnings: Warning[];
}

const strings = (value: unknown, max = 30): string[] | null =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]).map((s) => line(s, max) ?? "").filter(Boolean) : null;

export function parseCart(body: unknown): Cart {
  const raw = record(record(body)?.cart);
  const bad = () => new HttpError(200, "BAD_RESPONSE");
  if (!raw || !Array.isArray(raw.items) || !Array.isArray(raw.warnings)) throw bad();

  const restaurantRaw = record(raw.restaurant);
  const restaurant = restaurantRaw
    ? { id: line(restaurantRaw.id, 64), name: line(restaurantRaw.name), isOpen: restaurantRaw.isOpen }
    : null;
  if (raw.restaurant !== null && !(restaurant && restaurant.id && restaurant.name && typeof restaurant.isOpen === "boolean")) throw bad();

  const items = raw.items.map((item): CartLine => {
    const r = record(item);
    const dishId = line(r?.dishId, 64);
    const name = line(r?.name);
    const quantity = number(r?.quantity, 1, 1000);
    const unitPrice = number(r?.unitPrice, 0, 1_000_000);
    const lineTotal = number(r?.lineTotal, 0, 100_000_000);
    if (!dishId || !name || quantity === null || !Number.isInteger(quantity) || unitPrice === null || lineTotal === null) throw bad();
    return { dishId, name, quantity, unitPrice, lineTotal };
  });
  const total = number(raw.total, 0, 100_000_000);
  const eta = raw.etaMinutes === null ? null : number(raw.etaMinutes, 0, 100_000);
  const budget = raw.budget === null ? null : number(raw.budget, 0, 100_000_000);
  const eff = record(raw.effectiveRestrictions);
  const tmp = record(raw.restrictions);
  const effAllergens = strings(eff?.allergens);
  const tmpDiets = strings(tmp?.diets);
  const tmpAllergens = strings(tmp?.allergens);
  const effMax = eff?.maxTotal === null ? null : number(eff?.maxTotal, 0, 100_000_000);
  const tmpMax = tmp?.maxTotal === null ? null : number(tmp?.maxTotal, 0, 100_000_000);
  if (
    total === null || (raw.etaMinutes !== null && eta === null) || (raw.budget !== null && budget === null) ||
    !eff || !tmp || !effAllergens || !tmpDiets || !tmpAllergens ||
    (eff.maxTotal !== null && effMax === null) || (tmp.maxTotal !== null && tmpMax === null) ||
    !(eff.diet === null || typeof eff.diet === "string") || (items.length > 0) !== (restaurant !== null)
  ) {
    throw bad();
  }
  const warnings = raw.warnings.map((item): Warning => {
    const r = record(item);
    const code = line(r?.code, 40);
    if (!code) throw bad();
    return { code, ...(typeof r?.dishId === "string" ? { dishId: line(r.dishId, 64)! } : {}) };
  });
  return {
    restaurant: restaurant && { id: restaurant.id!, name: restaurant.name!, isOpen: restaurant.isOpen as boolean },
    items,
    total,
    etaMinutes: eta,
    budget,
    effective: { diet: eff.diet === null ? null : (line(eff.diet, 20) as string), allergens: effAllergens, maxTotal: effMax },
    temporary: { diets: tmpDiets, allergens: tmpAllergens, maxTotal: tmpMax },
    warnings,
  };
}

export const getCart = async () => parseCart(await request("GET", "/cart"));

/** `quantity` adds to what is there; `setQuantity` replaces it. The server judges every rule. */
export const changeCart = async (dishId: string, change: { quantity: number } | { setQuantity: number }, replaceCart = false) =>
  parseCart(await request("POST", "/cart/items", { dishId, ...change, ...(replaceCart ? { replaceCart: true } : {}) }));

export const removeLine = async (dishId: string) => parseCart(await request("DELETE", `/cart/items/${encodeURIComponent(dishId)}`));

export const emptyCart = async () => void (await request("DELETE", "/cart"));

/** The comparison that decides whether what a person reviewed is still what is in the cart. */
export const signature = (cart: Cart) => JSON.stringify([cart.restaurant?.id ?? null, cart.items.map((i) => [i.dishId, i.quantity, i.unitPrice]), cart.total, cart.temporary]);
