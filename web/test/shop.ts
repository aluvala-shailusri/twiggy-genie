import { vi } from "vitest";

export const json = (status: number, body: unknown) =>
  Promise.resolve(new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

interface DishRow { id: string; name: string; price: number; restaurantId: string }
/** Order ids as the backend makes them: UUIDs. */
export const orderUuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const RESTAURANTS: Record<string, { name: string; isOpen: boolean }> = {
  R1: { name: "Spice Room", isOpen: true },
  R2: { name: "Dum House", isOpen: true },
};
export const DISHES: DishRow[] = [
  { id: "D1", name: "Idli", price: 100, restaurantId: "R1" },
  { id: "D2", name: "Dosa", price: 150, restaurantId: "R1" },
  { id: "D3", name: "Biryani", price: 300, restaurantId: "R2" },
];

const STRICT = ["jain", "veg", "eggetarian", null];

/**
 * A stand-in for the server that keeps its rules: the server judges, answers with the whole cart,
 * and refuses with its own codes. `session` plays the HttpOnly cookie. Tests change `state` to make
 * the server move on behind the page.
 */
export function shop(start: { session?: boolean } = {}) {
  const state = {
    session: start.session ?? true,
    prices: Object.fromEntries(DISHES.map((d) => [d.id, d.price])) as Record<string, number>,
    cart: { restaurantId: null as string | null, lines: {} as Record<string, number>, temp: { diets: [] as string[], allergens: [] as string[], maxTotal: null as number | null } },
    blocked: {} as Record<string, string>,
    totalOverride: null as number | null,
    extraOverride: null as boolean | null,
    warnings: [] as unknown[],
    policy: { version: 3, diet: "veg" as string | null, allergens: ["dairy"] as string[], unsupported: [] as string[], waived: [] as string[], unresolved: [] as string[], otherLanguagesCovered: false },
    previewTtlMs: 600_000,
    checkoutBlock: null as string | null,
    /** Carry out the next placement, then lose the answer on the way back. */
    dropNextPlacement: false,
    /** Carry out the next cancellation, then lose the answer on the way back. */
    dropNextCancel: false,
    orders: [] as any[],
    confirmations: {} as Record<string, any>,
    profile: { fullName: "Asha", address: null, city: "Bengaluru", diet: "veg", allergens: ["dairy"], defaultBudget: 500 },
  };
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const hold: Record<string, (() => Promise<Response>) | undefined> = {};
  const once: Record<string, (() => Promise<Response>)[]> = {};
  let lastSignal: AbortSignal | undefined;
  const dish = (id: string) => DISHES.find((d) => d.id === id);

  const view = () => {
    const ids = Object.keys(state.cart.lines).sort();
    const items = ids.map((id) => ({ dishId: id, name: dish(id)!.name, quantity: state.cart.lines[id]!, unitPrice: state.prices[id]!, lineTotal: state.prices[id]! * state.cart.lines[id]! }));
    const sum = items.reduce((n, i) => n + i.lineTotal, 0);
    const r = state.cart.restaurantId ? RESTAURANTS[state.cart.restaurantId]! : null;
    return {
      restaurant: r ? { id: state.cart.restaurantId, name: r.name, isOpen: r.isOpen } : null,
      items,
      total: state.totalOverride ?? sum,
      etaMinutes: items.length ? 40 : null,
      budget: state.profile.defaultBudget,
      effectiveRestrictions: { diet: state.policy.diet ?? state.profile.diet, allergens: [...new Set([...state.profile.allergens, ...state.policy.allergens, ...state.cart.temp.allergens])].sort(), maxTotal: state.cart.temp.maxTotal ?? state.profile.defaultBudget },
      restrictions: { diets: state.cart.temp.diets, allergens: state.cart.temp.allergens, maxTotal: state.cart.temp.maxTotal },
      warnings: state.warnings,
    };
  };

  const change = (body: any) => {
    const d = dish(body.dishId);
    if (!d) return json(404, { error: "NOT_FOUND" });
    const before = state.cart.lines[d.id] ?? 0;
    const after = body.setQuantity ?? before + body.quantity;
    if (after > 50) return json(422, { error: "INVALID_QUANTITY", max: 50 });
    if (after > before) {
      if (state.blocked[d.id]) return json(409, { error: state.blocked[d.id] });
      const switching = state.cart.restaurantId !== null && state.cart.restaurantId !== d.restaurantId;
      if (switching && !body.replaceCart) return json(409, { error: "DIFFERENT_RESTAURANT", restaurantId: state.cart.restaurantId });
      if (switching) state.cart.lines = {};
      state.cart.restaurantId = d.restaurantId;
    }
    if (after === 0) delete state.cart.lines[d.id];
    else state.cart.lines[d.id] = after;
    if (!Object.keys(state.cart.lines).length) state.cart.restaurantId = null;
    return json(200, { cart: view() });
  };

  const handle = (method: string, path: string, body: any): Promise<Response> => {
    const key = `${method} ${path}`;
    const queued = once[key]?.shift();
    if (queued) return queued();
    if (hold[key]) return hold[key]!();
    if (path.startsWith("/public/")) {
      const m = /^\/public\/restaurants\/(R\d)\/menu$/.exec(path);
      if (m) {
        const r = RESTAURANTS[m[1]!]!;
        const dishes = DISHES.filter((d) => d.restaurantId === m[1]).map((d) => ({ id: d.id, name: d.name, price: state.prices[d.id], vegType: "veg", jainFriendly: true, spiceLevel: 1, allergens: [], prepMinutes: 10, rating: 4.5 }));
        return json(200, { restaurant: { id: m[1], name: r.name, city: "Bengaluru", cuisine: "South Indian", rating: 4.4, isOpen: r.isOpen, openHours: null, priceBand: 2 }, total: dishes.length, nextOffset: null, dishes });
      }
      return json(200, { city: "Bengaluru", total: 0, nextOffset: null, restaurants: [] });
    }
    if (path === "/auth/me") return state.session ? json(200, { user: { email: "asha@example.com", createdAt: "2026-01-05T10:00:00Z" } }) : json(401, { error: "UNAUTHENTICATED" });
    if (path === "/auth/logout") return ((state.session = false), json(204, null));
    if (!state.session) return json(401, { error: "UNAUTHENTICATED" });
    if (path === "/profile" && method === "GET") return json(200, { profile: state.profile });
    if (path === "/cart" && method === "GET") return json(200, { cart: view() });
    if (path === "/cart" && method === "DELETE") {
      state.cart = { restaurantId: null, lines: {}, temp: { diets: [], allergens: [], maxTotal: null } };
      return json(204, null);
    }
    if (path === "/cart/items" && method === "POST") return change(body);
    const del = /^\/cart\/items\/(.+)$/.exec(path);
    if (del && method === "DELETE") return change({ dishId: decodeURIComponent(del[1]!), setQuantity: 0 });
    if (path === "/orders/preview" && method === "POST") {
      const v = view();
      if (!v.items.length) return json(409, { error: "EMPTY_CART" });
      if (state.checkoutBlock) return json(409, { error: state.checkoutBlock });
      const id = `conf-${Object.keys(state.confirmations).length + 1}`;
      state.confirmations[id] = { cartSig: JSON.stringify([v.items, state.prices]), items: v.items, total: v.total, restaurant: v.restaurant, expiresAt: Date.now() + state.previewTtlMs, used: false, orderId: null };
      return json(200, {
        confirmationId: id, previewId: id, restaurant: { id: v.restaurant!.id, name: v.restaurant!.name }, items: v.items, total: v.total, etaMinutes: 40,
        address: (state.profile as any).address ?? null, expiresAt: new Date(state.confirmations[id].expiresAt).toISOString(),
        requiresExtraConfirmation: state.extraOverride ?? v.total * 100 > 200_000, effectiveRestrictions: v.effectiveRestrictions,
      });
    }
    if (path === "/orders" && method === "POST") {
      const c = state.confirmations[body.confirmationId];
      if (!c) return json(404, { error: "NOT_FOUND" });
      if (c.used) return json(409, { error: "CONFIRMATION_USED", orderId: c.orderId });
      if (c.expiresAt <= Date.now()) return json(409, { error: "CONFIRMATION_EXPIRED" });
      if (c.cartSig !== JSON.stringify([view().items, state.prices])) return json(409, { error: "CONFIRMATION_STALE" });
      const orderId = orderUuid(state.orders.length + 1);
      const at = new Date().toISOString();
      const order = { orderId, restaurant: { id: c.restaurant.id, name: c.restaurant.name }, status: "PLACED", items: c.items, total: c.total, etaMinutes: 40, address: (state.profile as any).address ?? null, placedAt: at, timeline: [{ status: "PLACED", at }] };
      state.orders.unshift(order);
      c.used = true;
      c.orderId = orderId;
      state.cart = { restaurantId: null, lines: {}, temp: { diets: [], allergens: [], maxTotal: null } };
      if (state.dropNextPlacement) {
        state.dropNextPlacement = false;
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return json(201, { order });
    }
    if (path === "/orders" && method === "GET") return json(200, { orders: state.orders });
    const ord = /^\/orders\/([^/]+)(\/cancel)?$/.exec(path);
    if (ord) {
      const order = state.orders.find((o) => o.orderId === decodeURIComponent(ord[1]!));
      if (!order) return json(404, { error: "NOT_FOUND" });
      if (!ord[2]) return json(200, { order });
      if (order.status === "CANCELLED") return json(200, { order });
      if (!["PLACED", "ACCEPTED", "PREPARING"].includes(order.status)) return json(409, { error: "NOT_CANCELLABLE", status: order.status });
      order.status = "CANCELLED";
      order.timeline.push({ status: "CANCELLED", at: new Date().toISOString() });
      if (state.dropNextCancel) {
        state.dropNextCancel = false;
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return json(200, { order });
    }
    if (path === "/safety-settings" && method === "GET") return json(200, { settings: state.policy });
    if (path === "/safety-settings" && method === "PUT") {
      const p = state.policy;
      if (body.version !== p.version) return json(409, { error: "SAFETY_SETTINGS_CHANGED", settings: p });
      const removals = [...(STRICT.indexOf(body.diet) > STRICT.indexOf(p.diet) ? ["diet"] : []), ...p.allergens.filter((a) => !body.allergens.includes(a))];
      if ([...removals].sort().join() !== [...body.confirmRemovals].sort().join()) return json(409, { error: "REMOVAL_NOT_CONFIRMED", removals });
      if ([...p.unsupported].sort().join() !== [...body.acceptUnchecked].sort().join()) return json(409, { error: "RESTRICTIONS_CHANGED", unsupported: p.unsupported });
      const material = body.diet !== p.diet || body.allergens.join() !== p.allergens.join();
      state.policy = { ...p, diet: body.diet, allergens: [...body.allergens].sort(), unsupported: [], waived: [...p.waived, ...p.unsupported], unresolved: [], otherLanguagesCovered: body.otherLanguagesCovered, version: p.version + (material ? 1 : 0) };
      return json(200, { settings: state.policy });
    }
    return json(404, { error: "NOT_FOUND" });
  };

  const fetch = vi.fn((url: string, init: RequestInit = {}) => {
    const path = url.replace(/^\/api/, "").split("?")[0]!;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    lastSignal = init.signal ?? undefined;
    const answer = handle(method, path, body);
    // Like a real fetch, give up with an AbortError when the caller's signal fires.
    const signal = init.signal;
    if (!signal) return answer;
    return new Promise<Response>((resolve, reject) => {
      const abort = () => reject(new DOMException("aborted", "AbortError"));
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      answer.then(resolve, reject);
    });
  });
  vi.stubGlobal("fetch", fetch);
  return {
    state,
    calls,
    /** The abort signal of the request being made right now, for a body that fails only when the caller gives up. */
    signal: () => lastSignal,
    hold,
    /** The server's answer for the cart as it is right now. */
    cartResponse: () => json(200, { cart: view() }),
    /** Answers the next such request with this, once. */
    next: (key: string, answer: () => Promise<Response>) => (once[key] ??= []).push(answer),
    of: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path),
    /** The simulation moving an order on, as the server would record it. */
    advance: (orderId: string, status: string) => {
      const o = state.orders.find((x) => x.orderId === orderId)!;
      o.status = status;
      o.timeline.push({ status, at: new Date().toISOString() });
    },
    fill: (lines: Record<string, number>) => {
      const first = dish(Object.keys(lines)[0]!)!;
      state.cart.restaurantId = first.restaurantId;
      state.cart.lines = { ...lines };
    },
  };
}

/** A response that waits to be released, to look at the page while the server is still thinking. */
export function deferred() {
  let release!: (r: Response) => void;
  const promise = new Promise<Response>((resolve) => (release = resolve));
  return { answer: () => promise, release };
}
