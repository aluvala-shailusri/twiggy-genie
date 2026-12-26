import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import express from "express";
import { after, before, beforeEach, describe, test, type TestContext } from "node:test";
import { importDataset } from "../src/db/seed.js";
import { AppError } from "../src/errors.js";
import { userLimiter } from "../src/middleware/security.js";
import { DEFAULT_LIMITS } from "../src/routes/api.js";
import { addToCart, clearCart, viewCart } from "../src/services/cart.js";
import { searchRestaurants } from "../src/services/catalog.js";
import { cancelOrder, placeOrder, previewOrder, trackOrder } from "../src/services/orders.js";
import { commerce, distanceKm, etaMinutes } from "../src/services/policy.js";
import { fixtures, INJECTION, writeDataset } from "./fixtures.js";
import { connectThrough, serve, startDatabase, within } from "./helpers.js";

const generous = { windowMs: 60_000, limit: 10_000 };
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

describe("M2 commerce against PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof startDatabase>>;
  let app: Awaited<ReturnType<typeof serve>>;
  let time = Date.parse("2026-12-24T12:00:00Z");
  const settings = { now: () => new Date(time) };
  const wait = (seconds: number) => void (time += seconds * 1000);
  let users = 0;

  before(async () => {
    database = await startDatabase();
    const dataset = await writeDataset(fixtures());
    await importDataset(database.db, dataset.directory);
    await dataset.remove();
    app = await serve({ db: database.db, settings, limits: { login: generous, signup: generous, evalToken: generous } });
  });
  after(async () => {
    await app?.close();
    await database?.stop();
  });
  beforeEach(async () => {
    // Tests that change the catalog put it back here.
    await database.db.query("UPDATE restaurants SET lat = CASE id WHEN 'R002' THEN 13.06 WHEN 'R004' THEN 19.07 ELSE 12.97 END");
    await database.db.query("UPDATE dishes SET prep_minutes = 10, restaurant_id = 'R001' WHERE id = 'D0001'");
    await database.db.query("UPDATE restaurants SET is_open = (id <> 'R003')");
    await database.db.query("UPDATE dishes SET price_paise = 50000 WHERE id = 'D0001'");
  });

  /** A signed-in user with a profile, plus shorthands for the routes. */
  async function shopper(profile: Record<string, unknown> = {}) {
    const email = `shopper${++users}@example.com`;
    const signup = await app.call("POST", "/api/auth/signup", { body: { email, password: "correct horse battery" } });
    const headers = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
    const get = (path: string) => app.call("GET", `/api${path}`, { headers });
    const post = (path: string, body?: unknown) => app.call("POST", `/api${path}`, { headers, body });
    const patched = await app.call("PATCH", "/api/profile", {
      headers,
      body: { city: "Bengaluru", diet: "nonveg", ...profile },
    });
    assert.equal(patched.status, 200, patched.text);
    const id = (await database.db.query("SELECT id FROM users WHERE email = $1", [email])).rows[0].id as string;
    const user = {
      id,
      headers,
      get,
      post,
      remove: (path: string) => app.call("DELETE", `/api${path}`, { headers }),
      patch: (body: unknown) => app.call("PATCH", "/api/profile", { headers, body }),
      add: (dishId: string, quantity = 1, extra: object = {}) => post("/cart/items", { dishId, quantity, ...extra }),
      set: (dishId: string, setQuantity: number) => post("/cart/items", { dishId, setQuantity }),
      cart: async () => (await get("/cart")).body.cart,
      preview: (body?: unknown) => post("/orders/preview", body),
      place: (confirmationId: string) => post("/orders", { confirmationId }),
      async order(dishId = "D0001") {
        assert.equal((await user.add(dishId)).status, 200);
        const preview = await user.preview();
        const placed = await user.place(preview.body.confirmationId);
        assert.equal(placed.status, 201, placed.text);
        return placed.body.order;
      },
    };
    return user;
  }

  const refused = (response: { status: number; body: any }, status: number, error: string) => {
    assert.deepEqual([response.status, response.body.error], [status, error], JSON.stringify(response.body));
    return response.body;
  };
  const orderCount = async (userId: string) =>
    (await database.db.query("SELECT count(*)::int AS n FROM orders WHERE user_id = $1", [userId])).rows[0].n as number;
  const ids = (body: any) => body.restaurants.map((restaurant: any) => restaurant.id);
  const dishIds = (body: any) => body.restaurants.flatMap((r: any) => r.dishes.map((d: any) => d.id)).sort();

  test("commerce routes need a session and refuse cross-origin writes", async () => {
    for (const [method, path] of [
      ["GET", "/api/restaurants"],
      ["GET", "/api/restaurants/R001/menu"],
      ["GET", "/api/cart"],
      ["POST", "/api/cart/items"],
      ["DELETE", "/api/cart"],
      ["POST", "/api/orders/preview"],
      ["POST", "/api/orders"],
      ["GET", "/api/orders"],
      ["POST", `/api/orders/${UNKNOWN_ID}/cancel`],
    ] as const) {
      assert.equal((await app.call(method, path)).status, 401, `${method} ${path}`);
    }
    const user = await shopper();
    const forged = await app.call("POST", "/api/cart/items", {
      headers: { ...user.headers, origin: "https://attacker.example" },
      body: { dishId: "D0001", quantity: 1 },
    });
    assert.equal(forged.status, 403);
  });

  test("search filters by city, cuisine, rating, price, spice, ETA and text", async () => {
    const user = await shopper({ lat: 12.97, lng: 77.59 });
    const search = async (query: string) => (await user.get(`/restaurants${query}`)).body;
    // Open restaurants by rating, then closed ones. Mumbai is never mixed in.
    assert.deepEqual(ids(await search("")), ["R001", "R002", "R003"]);
    assert.equal((await search("")).restaurants[2].isOpen, false);
    assert.deepEqual(ids(await search("?cuisine=chinese")), ["R002"]);
    assert.deepEqual(ids(await search("?minRating=4.2")), ["R001", "R003"]);
    assert.deepEqual(dishIds(await search("?maxDishPrice=100")), ["D0005", "D0006", "D0008"]);
    assert.deepEqual(dishIds(await search("?spice=4")), ["D0002"]);
    assert.deepEqual(dishIds(await search("?q=dosa")), ["D0001"]);
    assert.deepEqual(ids(await search("?limit=1")), ["R001"]);
    // R002 is 10 km away: 20 minutes of cooking plus 30 of travel.
    assert.deepEqual(ids(await search("?maxEtaMinutes=49")), ["R001", "R003"]);
    assert.deepEqual(ids(await search("?maxEtaMinutes=51")), ["R001", "R002", "R003"]);
    refused(await user.get("/restaurants?limit=0"), 400, "INVALID_INPUT");
    refused(await user.get("/restaurants?restrictions=x"), 400, "INVALID_INPUT");

    const other = (await search("?city=mumbai")).restaurants[0];
    assert.deepEqual([other.id, other.deliverable, other.etaMinutes], ["R004", false, null]);
  });

  /** Delivery fields of one restaurant as search and as the menu report them. */
  async function delivery(user: Awaited<ReturnType<typeof shopper>>, restaurantId: string, city: string) {
    const found = (await user.get(`/restaurants${city}`)).body.restaurants.find((r: any) => r.id === restaurantId);
    const menu = (await user.get(`/restaurants/${restaurantId}/menu`)).body;
    const view = ({ deliverable, reason }: any) => ({ deliverable, reason });
    assert.deepEqual(view(found), view(menu.restaurant), "search and menu disagree");
    const blocked = menu.dishes[0].blockedReasons as string[];
    if (menu.restaurant.reason) assert.ok(blocked.includes(menu.restaurant.reason));
    assert.equal(found.etaMinutes === null, !found.deliverable);
    assert.equal(menu.dishes[0].etaMinutes === null, !found.deliverable);
    return view(found);
  }

  test("without a profile city nothing is deliverable, whatever city is browsed", async () => {
    const user = await shopper({ city: null });
    // Nothing to search without a city; the menu still explains itself.
    refused(await user.get("/restaurants"), 422, "CITY_REQUIRED");
    const menu = (await user.get("/restaurants/R001/menu")).body;
    assert.deepEqual([menu.restaurant.deliverable, menu.restaurant.reason], [false, "CITY_REQUIRED"]);
    assert.ok(menu.dishes.every((d: any) => !d.eligible && d.blockedReasons.includes("CITY_REQUIRED")));
    for (const [id, city] of [["R001", "Bengaluru"], ["R001", "bangalore"], ["R004", "Mumbai"]] as const) {
      assert.deepEqual(await delivery(user, id, `?city=${city}`), { deliverable: false, reason: "CITY_REQUIRED" });
    }
    const filtered = (await user.get("/restaurants?city=Bengaluru&maxEtaMinutes=1440")).body;
    assert.deepEqual(filtered.restaurants, []);
    refused(await user.add("D0001"), 422, "CITY_REQUIRED");
  });

  test("delivery follows the profile city, not the browsed one", async () => {
    const user = await shopper({ city: "Mumbai" });
    assert.deepEqual(await delivery(user, "R001", "?city=Bengaluru"), { deliverable: false, reason: "NOT_DELIVERABLE" });
    assert.deepEqual(await delivery(user, "R004", ""), { deliverable: true, reason: null });
    await user.patch({ city: "Atlantis" });
    assert.deepEqual(await delivery(user, "R001", "?city=Bengaluru"), { deliverable: false, reason: "UNKNOWN_CITY" });
  });

  test("a matching profile city, by alias or case, is deliverable in search and menu", async () => {
    for (const city of ["Bengaluru", "BANGALORE"]) {
      const user = await shopper({ city });
      for (const query of ["", "?city=bangalore"]) {
        assert.deepEqual(await delivery(user, "R001", query), { deliverable: true, reason: null });
      }
      // Closure stays a separate, existing rule.
      assert.deepEqual(await delivery(user, "R003", ""), { deliverable: true, reason: null });
      refused(await user.add("D0008"), 409, "RESTAURANT_CLOSED");
    }
  });

  test("cities match case-insensitively and by alias; unknown cities list the valid ones", async () => {
    const user = await shopper({ city: "bangalore" });
    for (const city of ["BENGALURU", "Bangalore", " bangalore "]) {
      assert.equal((await user.get(`/restaurants?city=${encodeURIComponent(city)}`)).body.city, "Bengaluru");
    }
    assert.equal((await user.get("/restaurants?city=Bombay")).body.city, "Mumbai");
    assert.equal((await user.add("D0001")).status, 200);

    for (const city of ["Atlantis", "constructor", "Madras"]) {
      const body = refused(await user.get(`/restaurants?city=${city}`), 422, "UNKNOWN_CITY");
      assert.deepEqual(body.validCities, ["Bengaluru", "Mumbai"]);
    }
    await user.patch({ city: "Atlantis" });
    refused(await user.add("D0001"), 422, "UNKNOWN_CITY");
    refused(await user.preview(), 422, "UNKNOWN_CITY");
  });

  test("aliases resolve when their canonical cities exist", async (t) => {
    const user = await shopper();
    t.after(async () => { await database.db.query("UPDATE restaurants SET city = 'Mumbai' WHERE id = 'R004'"); });
    for (const [alias, city] of [["New Delhi", "Delhi"], ["MADRAS", "Chennai"], ["poona", "Pune"]] as const) {
      await database.db.query("UPDATE restaurants SET city = $1 WHERE id = 'R004'", [city]);
      const found = await user.get(`/restaurants?city=${encodeURIComponent(alias)}`);
      assert.equal(found.body.city, city);
      assert.deepEqual(ids(found.body), ["R004"]);
    }
  });

  test("each diet allows exactly its dishes, in search, menu and cart", async () => {
    const expected: Record<string, string[]> = {
      veg: ["D0001", "D0002", "D0005", "D0006"],
      jain: ["D0001", "D0005", "D0006"],
      eggetarian: ["D0001", "D0002", "D0003", "D0005", "D0006"],
      nonveg: ["D0001", "D0002", "D0003", "D0004", "D0005", "D0006"],
    };
    for (const [diet, allowed] of Object.entries(expected)) {
      const user = await shopper({ diet });
      const menu = (await user.get("/restaurants/R001/menu")).body;
      assert.deepEqual(menu.dishes.filter((d: any) => d.eligible).map((d: any) => d.id), allowed, diet);
      for (const dish of menu.dishes) {
        const response = await user.set(dish.id, 1);
        if (allowed.includes(dish.id)) assert.equal(response.status, 200, `${diet} ${dish.id}`);
        else refused(response, 409, "DIET_BLOCKED");
      }
      const found = dishIds((await user.get("/restaurants?restaurantName=Kitchen%20R001")).body);
      assert.deepEqual(found, allowed.slice(0, 5), diet);
    }
  });

  test("a profile without a diet or city cannot add to the cart", async () => {
    const user = await shopper();
    await database.db.query("UPDATE profiles SET diet = NULL, version = version + 1 WHERE user_id = $1", [user.id]);
    refused(await user.add("D0001"), 422, "PROFILE_INCOMPLETE");
    await user.patch({ diet: "veg", city: null });
    refused(await user.add("D0001"), 422, "CITY_REQUIRED");
  });

  test("listed and unknown allergens are blocked for allergic users", async () => {
    const user = await shopper({ allergens: ["peanut"] });
    refused(await user.add("D0002"), 409, "ALLERGEN_BLOCKED");
    refused(await user.add("D0006"), 409, "ALLERGEN_BLOCKED");
    assert.equal((await user.add("D0001")).status, 200);
    const menu = (await user.get("/restaurants/R001/menu")).body;
    const unknown = menu.dishes.find((d: any) => d.id === "D0006");
    assert.deepEqual([unknown.allergens, unknown.eligible], [null, false]);
    assert.ok(!dishIds((await user.get("/restaurants")).body).some((id: string) => ["D0002", "D0006"].includes(id)));
    // Without any allergy, unknown is not a reason to refuse.
    assert.equal((await (await shopper()).add("D0006")).status, 200);
  });

  test("unrecognized database allergen blocks an allergic shopper", async (t) => {
    const user = await shopper({ allergens: ["soy"] });
    await user.add("D0001");
    const preview = (await user.preview()).body;
    t.after(async () => { await database.db.query("UPDATE dishes SET allergens = '{}' WHERE id = 'D0001'"); });
    await database.db.query("UPDATE dishes SET allergens = '{unknown}' WHERE id = 'D0001'");
    refused(await user.place(preview.confirmationId), 409, "ALLERGEN_BLOCKED");
    refused(await user.preview(), 409, "ALLERGEN_BLOCKED");
    refused(await user.add("D0001"), 409, "ALLERGEN_BLOCKED");
    assert.equal(await orderCount(user.id), 0);
  });

  test("an allergy declared after adding blocks preview and placement", async () => {
    const user = await shopper();
    await user.add("D0002");
    const confirmation = (await user.preview()).body.confirmationId;
    await user.patch({ allergens: ["peanut"] });
    refused(await user.place(confirmation), 409, "CONFIRMATION_STALE");
    refused(await user.preview(), 409, "ALLERGEN_BLOCKED");
    assert.deepEqual((await user.cart()).warnings, [{ code: "ALLERGEN_BLOCKED", dishId: "D0002" }]);
    // Removing is always possible.
    assert.equal((await user.remove("/cart/items/D0002")).body.cart.items.length, 0);
  });

  test("closed restaurants are refused when adding, previewing and placing", async () => {
    const user = await shopper();
    refused(await user.add("D0008"), 409, "RESTAURANT_CLOSED");
    await user.add("D0001");
    const confirmation = (await user.preview()).body.confirmationId;
    await database.db.query("UPDATE restaurants SET lat = CASE id WHEN 'R002' THEN 13.06 WHEN 'R004' THEN 19.07 ELSE 12.97 END");
    await database.db.query("UPDATE dishes SET prep_minutes = 10, restaurant_id = 'R001' WHERE id = 'D0001'");
    await database.db.query("UPDATE restaurants SET is_open = false WHERE id = 'R001'");
    refused(await user.place(confirmation), 409, "RESTAURANT_CLOSED");
    refused(await user.preview(), 409, "RESTAURANT_CLOSED");
    refused(await user.add("D0001"), 409, "RESTAURANT_CLOSED");
    assert.equal(await orderCount(user.id), 0);
  });

  test("quantity adds, setQuantity replaces, and only one may be sent", async () => {
    const user = await shopper();
    await user.add("D0001", 2);
    assert.equal((await user.add("D0001", 3)).body.cart.items[0].quantity, 5);
    assert.equal((await user.set("D0001", 2)).body.cart.items[0].quantity, 2);
    for (const body of [
      { dishId: "D0001", quantity: 1, setQuantity: 1 },
      { dishId: "D0001" },
      { dishId: "D0001", quantity: 0 },
      { dishId: "D0001", quantity: -1 },
      { dishId: "D0001", quantity: 1.5 },
      { dishId: "D0001", setQuantity: -1 },
      { dishId: "D0001", quantity: 1, price: 0 },
    ]) {
      refused(await user.post("/cart/items", body), 400, "INVALID_INPUT");
    }
    refused(await user.add("D0001", 49), 422, "INVALID_QUANTITY");
    refused(await user.add("D9999"), 404, "NOT_FOUND");
    assert.deepEqual((await user.set("D0001", 0)).body.cart, {
      restaurant: null,
      items: [],
      total: 0,
      etaMinutes: null,
      budget: null,
      effectiveRestrictions: { diet: "nonveg", allergens: [], maxTotal: null },
      restrictions: { diets: [], allergens: [], maxTotal: null },
      warnings: [],
    });
  });

  test("one restaurant per cart, unless it is replaced", async () => {
    const user = await shopper();
    await user.add("D0001");
    refused(await user.add("D0007"), 409, "DIFFERENT_RESTAURANT");
    refused(await user.add("D0009", 1, { replaceCart: true }), 409, "NOT_DELIVERABLE");
    assert.equal((await user.cart()).items[0].dishId, "D0001");
    const replaced = (await user.add("D0007", 1, { replaceCart: true })).body.cart;
    assert.deepEqual([replaced.restaurant.id, replaced.items.length], ["R002", 1]);
  });

  test("ETA is the longest preparation plus travel from the user, or from the city centre", async () => {
    const at = { lat: 12.97, lng: 77.59 };
    assert.ok(Math.abs(distanceKm(at, { lat: 13.06, lng: 77.59 }) - 10.0075) < 0.001);
    const user = await shopper(at);
    await user.add("D0001");
    assert.equal((await user.add("D0004")).body.cart.etaMinutes, 30);
    await user.add("D0007", 1, { replaceCart: true });
    assert.equal((await user.cart()).etaMinutes, etaMinutes(20, distanceKm(at, { lat: 13.06, lng: 77.59 }), 20));
    // No coordinates: the centre of the three Bengaluru restaurants, latitude 13.0.
    await user.patch({ lat: null, lng: null });
    assert.equal((await user.cart()).etaMinutes, etaMinutes(20, distanceKm({ lat: 13, lng: 77.59 }, { lat: 13.06, lng: 77.59 }), 20));
  });

  test("changing city drops coordinates that belonged to the old one", async () => {
    const user = await shopper({ lat: 12.97, lng: 77.59 });
    assert.equal((await user.patch({ city: "Bengaluru" })).body.profile.lat, 12.97);
    assert.equal((await user.patch({ city: "Mumbai" })).body.profile.lat, undefined);
    refused(await user.patch({ lat: 1 }), 400, "INVALID_INPUT");
  });

  test("the budget is enforced on the item total at add and preview", async () => {
    const user = await shopper({ defaultBudget: 800 });
    await user.add("D0001");
    const body = refused(await user.add("D0004"), 409, "BUDGET_EXCEEDED");
    assert.deepEqual([body.total, body.budget], [900, 800]);
    assert.equal((await user.add("D0002")).status, 200); // exactly 800
    await user.patch({ defaultBudget: 799 });
    refused(await user.preview(), 409, "BUDGET_EXCEEDED");
    // Lowering a quantity is allowed even while over budget.
    assert.equal((await user.set("D0002", 0)).status, 200);
  });

  test("restrictions only ever tighten", async () => {
    const user = await shopper({ diet: "veg", allergens: ["egg"], defaultBudget: 1000 });
    const first = await user.add("D0001", 1, { restrictions: { maxTotal: 5000, diet: "nonveg", allergens: [] } });
    const state = first.body.cart;
    assert.deepEqual([state.budget, state.restrictions.maxTotal], [1000, 1000]);
    // A looser diet changes nothing: the profile still applies.
    refused(await user.add("D0004"), 409, "DIET_BLOCKED");

    await user.preview({ restrictions: { maxTotal: 600.5, allergens: ["peanut"] } });
    await user.preview({ restrictions: { maxTotal: 900, allergens: [] } });
    const tightened = await user.cart();
    assert.deepEqual([tightened.budget, tightened.restrictions.allergens], [600.5, ["peanut"]]);
    refused(await user.add("D0002"), 409, "ALLERGEN_BLOCKED");
    refused(await user.add("D0001", 1, { restrictions: { maxTotal: 100000 } }), 409, "BUDGET_EXCEEDED");
    // Emptying the cart line by line does not lift them.
    await user.set("D0001", 0);
    assert.equal((await user.cart()).budget, 600.5);
    // Starting over does.
    assert.equal((await user.remove("/cart")).status, 204);
    assert.deepEqual((await user.cart()).restrictions, { diets: [], allergens: [], maxTotal: null });
  });

  test("a looser maxTotal is reported as ignored and the tighter one stays enforced", async () => {
    const user = await shopper({ defaultBudget: 1000 });
    const tighter = (await user.add("D0001", 1, { restrictions: { maxTotal: 700 } })).body.cart;
    assert.deepEqual(tighter.effectiveRestrictions, { diet: "nonveg", allergens: [], maxTotal: 700 });
    assert.deepEqual(tighter.ignoredRestrictions, []);

    const looser = [{ field: "maxTotal", requested: 900, effective: 700 }];
    const preview = (await user.preview({ restrictions: { maxTotal: 900 } })).body;
    assert.deepEqual([preview.effectiveRestrictions.maxTotal, preview.ignoredRestrictions], [700, looser]);

    const blocked = refused(await user.add("D0002", 1, { restrictions: { maxTotal: 900 } }), 409, "BUDGET_EXCEEDED");
    assert.deepEqual([blocked.budget, blocked.effectiveRestrictions.maxTotal, blocked.ignoredRestrictions], [700, 700, looser]);
    const cart = await user.cart();
    assert.deepEqual([cart.effectiveRestrictions.maxTotal, cart.items[0].quantity], [700, 1]);
    assert.equal(cart.ignoredRestrictions, undefined);
  });

  test("looser diets and empty allergen lists are reported as ignored", async () => {
    const user = await shopper({ diet: "veg", allergens: ["egg"], defaultBudget: 800 });
    const requested = { diet: "nonveg", allergens: [], maxTotal: 5000 };
    const response = (await user.add("D0001", 1, { restrictions: requested })).body.cart;
    assert.deepEqual(response.effectiveRestrictions, { diet: "veg", allergens: ["egg"], maxTotal: 800 });
    assert.deepEqual(response.ignoredRestrictions, [
      { field: "diet", requested: "nonveg", effective: "veg" },
      { field: "allergens", requested: [], effective: ["egg"] },
      { field: "maxTotal", requested: 5000, effective: 800 },
    ]);
    const stricter = (await user.add("D0005", 1, { restrictions: { diet: "jain", allergens: ["soy"] } })).body.cart;
    assert.deepEqual(stricter.effectiveRestrictions, { diet: "jain", allergens: ["egg", "soy"], maxTotal: 800 });
    assert.deepEqual(stricter.ignoredRestrictions, []);
  });

  test("the commerce limit is per user, and leaves login and eval tokens alone", async (t) => {
    const limited = await serve({ db: database.db, settings, limits: { commerce: { windowMs: 60_000, limit: 3 } } });
    t.after(() => limited.close());
    const [alice, bob] = [await shopper(), await shopper()];
    const get = (user: typeof alice, path = "/api/cart", extra: Record<string, string> = {}) =>
      limited.call("GET", path, { headers: { ...user.headers, ...extra } });

    for (const path of ["/api/cart", "/api/orders", "/api/restaurants"]) assert.equal((await get(alice, path)).status, 200);
    const over = await get(alice, "/api/cart", { "x-forwarded-for": "203.0.113.9" });
    assert.deepEqual([over.status, over.body.error], [429, "RATE_LIMIT_EXCEEDED"]);
    assert.ok(over.body.retryAfterSeconds > 0 && over.body.retryAfterSeconds <= 60);
    assert.equal(over.headers.get("retry-after"), String(over.body.retryAfterSeconds));
    assert.equal((await get(bob)).status, 200);

    // Not commerce routes, so the exhausted quota does not touch them.
    assert.equal((await get(alice, "/api/profile")).status, 200);
    for (let i = 0; i < 10; i++) {
      const token = await limited.call("POST", "/api/eval/token", { body: { diet: "veg", city: "Pune" } });
      assert.equal(token.status, 200);
    }
  });

  test("the default commerce limit is 300 requests a minute", async () => {
    const user = await shopper();
    for (let i = 0; i < DEFAULT_LIMITS.commerce.limit; i++) assert.equal((await user.get("/cart")).status, 200);
    assert.equal(DEFAULT_LIMITS.commerce.limit, 300);
    refused(await user.get("/cart"), 429, "RATE_LIMIT_EXCEEDED");
  });

  test("every limit answers 429 in the same shape, with a retry time", async (t) => {
    const one = { windowMs: 60_000, limit: 1 };
    const limited = await serve({ db: database.db, settings, limits: { login: one, signup: one, evalToken: one, commerce: one } });
    t.after(() => limited.close());
    const user = await shopper();
    const requests = {
      signup: () => limited.call("POST", "/api/auth/signup", { body: {} }),
      login: () => limited.call("POST", "/api/auth/login", { body: {} }),
      evalToken: () => limited.call("POST", "/api/eval/token", { body: {} }),
      commerce: () => limited.call("GET", "/api/cart", { headers: user.headers }),
    };
    for (const [name, send] of Object.entries(requests)) {
      assert.notEqual((await send()).status, 429, name);
      const over = await send();
      assert.equal(over.status, 429, name);
      assert.deepEqual(Object.keys(over.body), ["error", "retryAfterSeconds"], name);
      assert.equal(over.body.error, "RATE_LIMIT_EXCEEDED", name);
      assert.ok(over.body.retryAfterSeconds > 0 && over.body.retryAfterSeconds <= 60, name);
      assert.equal(over.headers.get("retry-after"), String(over.body.retryAfterSeconds), name);
    }
  });

  test("auth and eval-token thresholds are unchanged", () => {
    assert.deepEqual(
      [DEFAULT_LIMITS.login, DEFAULT_LIMITS.signup, DEFAULT_LIMITS.evalToken],
      [
        { windowMs: 900_000, limit: 10, skipSuccessfulRequests: true },
        { windowMs: 900_000, limit: 20 },
        { windowMs: 60_000, limit: 120 },
      ],
    );
  });

  test("one trusted proxy separates client quotas and anonymous commerce stops at authentication", async (t) => {
    const one = { windowMs: 60_000, limit: 1 };
    const server = await serve({ db: database.db, trustProxy: 1, limits: { evalToken: one, commerce: one } });
    t.after(() => server.close());
    const send = (ip: string) => server.call("POST", "/api/eval/token", {
      headers: { "x-forwarded-for": ip }, body: { diet: "veg", city: "Mumbai" },
    });
    assert.equal((await send("203.0.113.1")).status, 200);
    assert.equal((await send("203.0.113.2, 203.0.113.1")).status, 429);
    assert.equal((await send("203.0.113.2")).status, 200);
    for (let i = 0; i < 2; i++) assert.equal((await server.call("GET", "/api/cart")).status, 401);
  });

  test("standalone user limiter falls back to the address and ignores forwarding headers", async (t) => {
    const server = express().get("/", userLimiter({ windowMs: 60_000, limit: 2 }), (_req, res) => void res.end()).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    t.mock.method(console, "error", () => {}); // the library warns once about the unexpected header
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const statuses = [];
    for (let i = 1; i <= 3; i++) {
      statuses.push((await fetch(url, { headers: { "x-forwarded-for": `203.0.113.${i}` } })).status);
    }
    assert.deepEqual(statuses, [200, 200, 429]);
  });

  test("restrictions are kept even when the request that carried them is refused", async () => {
    const user = await shopper();
    refused(await user.add("D0002", 1, { restrictions: { allergens: ["peanut"] } }), 409, "ALLERGEN_BLOCKED");
    refused(await user.add("D0002"), 409, "ALLERGEN_BLOCKED");
    refused(await user.add("D0001", 1, { restrictions: { allergens: ["sesame"] } }), 400, "INVALID_INPUT");
  });

  test("services enforce restrictions without the routes", async () => {
    const user = await shopper({ defaultBudget: 700 });
    const shop = commerce(database.db, settings);
    const code = (expected: string) => (error: unknown) => error instanceof AppError && error.code === expected;
    const found = await searchRestaurants(shop, user.id, { restrictions: { diet: "jain", maxTotal: 450 } });
    assert.deepEqual(dishIds(found), ["D0005", "D0006", "D0007", "D0008"]);
    await assert.rejects(addToCart(shop, user.id, { dishId: "D0004", quantity: 1 }), code("DIET_BLOCKED"));
    await assert.rejects(addToCart(shop, user.id, { dishId: "D0001", quantity: 1 }), code("BUDGET_EXCEEDED"));
    await assert.rejects(addToCart(shop, user.id, { dishId: "D0005", quantity: 1, setQuantity: 2 }));
    assert.equal((await viewCart(shop, user.id)).budget, 450);
    await addToCart(shop, user.id, { dishId: "D0005", quantity: 1 });
    const preview = await previewOrder(shop, user.id);
    const order = await placeOrder(shop, user.id, { confirmationId: preview.confirmationId });
    await assert.rejects(trackOrder(shop, (await shopper()).id, order.orderId), code("NOT_FOUND"));
  });

  test("exactly ₹2,000 needs no extra confirmation; anything above does", async () => {
    const user = await shopper();
    await user.add("D0001", 4);
    const exact = (await user.preview()).body;
    assert.deepEqual([exact.total, exact.requiresExtraConfirmation], [2000, false]);
    await user.add("D0005");
    const above = (await user.preview()).body;
    assert.deepEqual([above.total, above.requiresExtraConfirmation], [2001, true]);
    // There is no argument by which a client can claim the second agreement.
    refused(await user.post("/orders", { confirmationId: above.confirmationId, highValueConfirmed: true }), 400, "INVALID_INPUT");
    await database.db.query("UPDATE dishes SET price_paise = 1 WHERE id = 'D0005'");
    await user.set("D0005", 1);
    assert.equal((await user.preview()).body.requiresExtraConfirmation, true); // one paisa over
    await database.db.query("UPDATE dishes SET price_paise = 100 WHERE id = 'D0005'");
  });

  test("placing an order snapshots it and empties the cart", async () => {
    const user = await shopper({ address: "12 MG Road" });
    await user.add("D0001", 2);
    const preview = (await user.preview()).body;
    assert.equal(preview.previewId, preview.confirmationId);
    const placed = (await user.place(preview.confirmationId)).body.order;
    assert.deepEqual([placed.status, placed.total, placed.address], ["PLACED", 1000, "12 MG Road"]);
    assert.equal((await user.cart()).items.length, 0);

    await database.db.query("UPDATE dishes SET price_paise = 99900 WHERE id = 'D0001'");
    const tracked = (await user.get(`/orders/${placed.orderId}`)).body.order;
    assert.deepEqual(tracked.items, [{ dishId: "D0001", name: "Plain Dosa", quantity: 2, unitPrice: 500, lineTotal: 1000 }]);
    await assert.rejects(database.db.query("UPDATE order_items SET unit_price_paise = 1 WHERE order_id = $1", [placed.orderId]));
    assert.deepEqual((await user.get("/orders")).body.orders.map((o: any) => o.orderId), [placed.orderId]);
  });

  test("an order item failure rolls back placement and allows retry", async () => {
    const user = await shopper();
    await user.add("D0001");
    const { confirmationId } = (await user.preview()).body;
    const before = await user.cart();
    await database.db.query("ALTER TABLE order_items ADD CONSTRAINT simulate_failure CHECK (dish_id <> 'D0001') NOT VALID");
    try {
      await assert.rejects(placeOrder(commerce(database.db, settings), user.id, { confirmationId }),
        { code: "23514", constraint: "simulate_failure" });
    } finally {
      await database.db.query("ALTER TABLE order_items DROP CONSTRAINT simulate_failure");
    }
    assert.equal(await orderCount(user.id), 0);
    assert.deepEqual(await user.cart(), before);
    assert.equal((await user.place(confirmationId)).status, 201);
  });

  test("missing, foreign and expired confirmations are refused", async () => {
    const [alice, bob] = [await shopper(), await shopper()];
    await alice.add("D0001");
    const confirmation = (await alice.preview()).body.confirmationId;
    refused(await alice.post("/orders", {}), 400, "INVALID_INPUT");
    refused(await alice.place(UNKNOWN_ID), 404, "NOT_FOUND");
    refused(await alice.place("not-a-uuid"), 404, "NOT_FOUND");
    refused(await bob.place(confirmation), 404, "NOT_FOUND");
    wait(10 * 60);
    refused(await alice.place(confirmation), 409, "CONFIRMATION_EXPIRED");
    assert.deepEqual([await orderCount(alice.id), await orderCount(bob.id)], [0, 0]);
  });

  test("a replayed confirmation is refused and names the existing order, even after expiry", async () => {
    const user = await shopper();
    await user.add("D0001");
    const confirmation = (await user.preview()).body.confirmationId;
    const orderId = (await user.place(confirmation)).body.order.orderId;
    assert.deepEqual(refused(await user.place(confirmation), 409, "CONFIRMATION_USED"), { error: "CONFIRMATION_USED", orderId });
    wait(3600);
    assert.equal(refused(await user.place(confirmation), 409, "CONFIRMATION_USED").orderId, orderId);
    assert.equal(await orderCount(user.id), 1);
  });

  test("cart, profile and price changes after preview make it stale", async () => {
    for (const change of ["cart", "restriction", "profile", "price"]) {
      const user = await shopper();
      await user.add("D0001");
      const confirmation = (await user.preview()).body.confirmationId;
      if (change === "cart") await user.add("D0005");
      if (change === "restriction") await user.preview({ restrictions: { allergens: ["soy"] } });
      if (change === "profile") await user.patch({ address: "Somewhere else" });
      if (change === "price") await database.db.query("UPDATE dishes SET price_paise = 40000 WHERE id = 'D0001'");
      refused(await user.place(confirmation), 409, "CONFIRMATION_STALE");
      assert.equal(await orderCount(user.id), 0, change);
    }
  });

  test("concurrent placement creates one order", async () => {
    const user = await shopper();
    await user.add("D0001");
    const preview = (await user.preview()).body;
    const confirmation = preview.confirmationId;
    const responses = await Promise.all(Array.from({ length: 6 }, () => user.place(confirmation)));
    assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409]);
    const placed = responses.find((r) => r.status === 201)!.body.order;
    const orderId = placed.orderId;
    assert.equal(placed.etaMinutes, preview.etaMinutes);
    assert.ok(responses.filter((r) => r.status === 409).every((r) => r.body.error === "CONFIRMATION_USED"));
    assert.ok(responses.filter((r) => r.status === 409).every((r) => r.body.orderId === orderId));
    assert.equal(await orderCount(user.id), 1);
  });

  test("two confirmations for one cart cannot both be placed", async () => {
    const user = await shopper();
    await user.add("D0001");
    const [first, second] = [(await user.preview()).body, (await user.preview()).body];
    const responses = await Promise.all([user.place(first.confirmationId), user.place(second.confirmationId)]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
    assert.equal(await orderCount(user.id), 1);
  });

  test("concurrent increments are all counted", async () => {
    const user = await shopper();
    const added = await Promise.all(Array.from({ length: 5 }, () => user.add("D0001")));
    assert.deepEqual(added.map((r) => r.status), [200, 200, 200, 200, 200]);
    assert.deepEqual(added.map((r) => r.body.cart.items[0].quantity).sort(), [1, 2, 3, 4, 5]);
    assert.equal((await user.cart()).items[0].quantity, 5);
  });

  // Next door to R001, so D0001's ETA is its 10 minutes of preparation: a step every 150 s.
  const NEXT_DOOR = { lat: 12.97, lng: 77.59 };
  const stepsAfter = (order: any) =>
    order.timeline.map((e: any) => [e.status, (Date.parse(e.at) - Date.parse(order.placedAt)) / 1000]);
  const read = async (user: Awaited<ReturnType<typeof shopper>>, orderId: string) =>
    (await user.get(`/orders/${orderId}`)).body.order;

  test("unchanged ETA matches confirmation, stored order, placement and tracking", async () => {
    const user = await shopper(NEXT_DOOR);
    await user.add("D0001");
    const preview = (await user.preview()).body;
    const placed = (await user.place(preview.confirmationId)).body.order;
    const tracked = await read(user, placed.orderId);
    const { rows } = await database.db.query(
      "SELECT c.eta_minutes AS confirmed, o.eta_minutes AS placed FROM orders o JOIN order_confirmations c ON c.id = o.confirmation_id WHERE o.id = $1",
      [placed.orderId],
    );
    assert.deepEqual(rows, [{ confirmed: 10, placed: 10 }]);
    assert.deepEqual([preview.etaMinutes, placed.etaMinutes, tracked.etaMinutes], [10, 10, 10]);
  });

  for (const change of ["increase", "decrease", "restaurant", "profile", "centroid", "concurrent"]) {
    test(`ETA change after preview rejects placement and permits fresh preview: ${change}`, async () => {
      // 0.044 degrees of latitude gives 15 minutes of travel at 20 km/h after rounding.
      const user = await shopper(change === "centroid" ? {} : { lat: 13.014, lng: 77.59 });
      await user.add("D0001");
      const preview = (await user.preview()).body;
      if (change !== "centroid") assert.equal(preview.etaMinutes, 25);
      if (change === "profile") assert.equal((await user.patch(NEXT_DOOR)).status, 200);
      else if (change === "restaurant" || change === "centroid") {
        await database.db.query("UPDATE restaurants SET lat = 14 WHERE id = $1", [change === "restaurant" ? "R001" : "R002"]);
      } else {
        await database.db.query("UPDATE dishes SET prep_minutes = $1 WHERE id = 'D0001'", [change === "decrease" ? 5 : 40]);
      }
      const before = await user.cart();
      assert.notEqual(before.etaMinutes, preview.etaMinutes);
      if (change === "increase") assert.equal(before.etaMinutes, 55);
      if (change === "decrease") assert.equal(before.etaMinutes, 20);
      const attempts = await Promise.all(Array.from({ length: change === "concurrent" ? 6 : 1 },
        () => user.place(preview.confirmationId)));
      for (const response of attempts) {
        assert.equal(response.status, 409);
        assert.deepEqual(response.body, { error: "CONFIRMATION_STALE" });
      }
      assert.equal(await orderCount(user.id), 0);
      const saved = await database.db.query("SELECT consumed_at FROM order_confirmations WHERE id = $1", [preview.confirmationId]);
      assert.deepEqual(saved.rows, [{ consumed_at: null }]);
      assert.deepEqual(await user.cart(), before);
      const fresh = (await user.preview()).body;
      assert.equal(fresh.etaMinutes, before.etaMinutes);
      const placed = await user.place(fresh.confirmationId);
      assert.equal(placed.status, 201);
      assert.equal(placed.body.order.etaMinutes, fresh.etaMinutes);
    });
  }

  test("a delivery speed change invalidates the confirmed ETA", async () => {
    const user = await shopper(NEXT_DOOR);
    await user.add("D0007");
    const { confirmationId } = (await user.preview()).body;
    const slow = commerce(database.db, { ...settings, speedKmh: 10 });
    await assert.rejects(placeOrder(slow, user.id, { confirmationId }),
      (e) => e instanceof AppError && e.status === 409 && e.code === "CONFIRMATION_STALE");
    assert.equal(await orderCount(user.id), 0);
  });

  test("changing a shorter prep time preserves the confirmed maximum", async () => {
    const user = await shopper(NEXT_DOOR);
    await user.add("D0001");
    await user.add("D0004");
    const preview = (await user.preview()).body;
    await database.db.query("UPDATE dishes SET prep_minutes = 20 WHERE id = 'D0001'");
    assert.equal(preview.etaMinutes, 30);
    assert.equal((await user.place(preview.confirmationId)).body.order.etaMinutes, 30);
  });

  test("moved dishes cannot be previewed or placed under the old restaurant", async () => {
    const user = await shopper();
    await user.add("D0001");
    const { confirmationId } = (await user.preview()).body;
    await database.db.query("UPDATE dishes SET restaurant_id = 'R002' WHERE id = 'D0001'");
    refused(await user.preview(), 409, "CART_STALE");
    refused(await user.place(confirmationId), 409, "CART_STALE");
    assert.equal(await orderCount(user.id), 0);
    assert.equal((await user.set("D0001", 0)).status, 200);
  });

  test("cart delivery failures preserve the reason and hide ETA", async () => {
    const user = await shopper();
    await user.add("D0001");
    for (const [city, code] of [["Mumbai", "NOT_DELIVERABLE"], ["Atlantis", "UNKNOWN_CITY"], [null, "CITY_REQUIRED"]]) {
      await user.patch({ city });
      const cart = await user.cart();
      assert.equal(cart.etaMinutes, null);
      assert.deepEqual(cart.warnings, [{ code }]);
    }
  });

  // Matches the cart read, not the row lock before it.
  const CART_READ = "temp_max_total_paise FROM carts";

  /**
   * A pool whose transaction stops just after the `occurrence`th query containing `sql`,
   * until `resume` is called.
   */
  function pausingAfter(t: TestContext, sql: string, occurrence: number) {
    let seen = 0;
    let reached!: () => void;
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    const resumed = new Promise<void>((resolve) => (resume = resolve));
    // A held client would keep the pool from closing, however the test ends.
    t.after(() => resume());
    const db = {
      query: database.db.query.bind(database.db),
      connect: connectThrough(database.db, (client) => ({
        async query(text: string, values?: unknown[]) {
          const result = await client.query(text, values);
          if (text.includes(sql) && ++seen === occurrence) {
            reached();
            await resumed;
          }
          return result;
        },
      })),
    } as unknown as typeof database.db;
    return { db, paused, resume };
  }

  /** Resolves once `count` database sessions are waiting for a lock. */
  async function lockWaiters(count: number) {
    for (let i = 0; i < 500; i++) {
      const { rows } = await database.db.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      if (rows[0].n >= count) return;
      await sleep(10);
    }
    assert.fail(`${count} lock waiters never appeared`);
  }

  /** The parts of a cart response that must come from one committed state. */
  const snapshotOf = (cart: any) => ({
    items: cart.items.map((item: any) => [item.dishId, item.quantity]),
    effectiveRestrictions: cart.effectiveRestrictions,
    restrictions: cart.restrictions,
    budget: cart.budget,
  });
  const unrestricted = (items: [string, number][]) => ({
    items,
    effectiveRestrictions: { diet: "nonveg", allergens: [], maxTotal: null },
    restrictions: { diets: [], allergens: [], maxTotal: null },
    budget: null,
  });
  const jainAdd = { dishId: "D0005", quantity: 1, restrictions: { diet: "jain", allergens: ["peanut"], maxTotal: 900 } };
  const jainSnapshot = {
    items: [["D0001", 1], ["D0005", 1]],
    effectiveRestrictions: { diet: "jain", allergens: ["peanut"], maxTotal: 900 },
    restrictions: { diets: ["jain"], allergens: ["peanut"], maxTotal: 900 },
    budget: 900,
  };

  test("concurrent cart replacement, reads and clearing return coherent snapshots", async () => {
    const user = await shopper();
    // Each dish is only ever added with its own limits, so a cart holding it must show them.
    const limits = { D0001: { allergen: "egg", maxTotal: 900 }, D0007: { allergen: "peanut", maxTotal: 800 } };
    // Set, not added: a line left by the last round must not double past the other dish's budget.
    const add = (dishId: keyof typeof limits) => user.post("/cart/items", {
      dishId,
      setQuantity: 1,
      replaceCart: true,
      restrictions: { allergens: [limits[dishId].allergen], maxTotal: limits[dishId].maxTotal },
    });
    for (let i = 0; i < 4; i++) {
      const results = await Promise.all([add("D0001"), add("D0007"), user.get("/cart"), user.remove("/cart")]);
      assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 204]);
      for (const { body } of results.slice(0, 3)) {
        const { restaurant, items, effectiveRestrictions, restrictions, budget } = body.cart;
        assert.deepEqual(effectiveRestrictions, { diet: "nonveg", allergens: restrictions.allergens, maxTotal: restrictions.maxTotal });
        assert.equal(budget, restrictions.maxTotal);
        if (!items.length) {
          assert.equal(restaurant, null);
          continue;
        }
        const dishId: keyof typeof limits = restaurant.id === "R001" ? "D0001" : "D0007";
        assert.deepEqual(items.map((item: any) => item.dishId), [dishId]);
        assert.ok(restrictions.allergens.includes(limits[dishId].allergen), JSON.stringify(body.cart));
        assert.ok(budget !== null && budget <= limits[dishId].maxTotal, JSON.stringify(body.cart));
      }
    }
  });

  test("a cart read overlapping a commit returns items and restrictions from before it", async (t) => {
    const user = await shopper();
    const shop = commerce(database.db, settings);
    await addToCart(shop, user.id, { dishId: "D0001", quantity: 1 });
    // Stop the reader between reading the restrictions and reading the items.
    const gate = pausingAfter(t, CART_READ, 1);
    const reading = viewCart(commerce(gate.db, settings), user.id);
    let writing: ReturnType<typeof addToCart> | undefined;
    try {
      await within(gate.paused, "the read to pause");
      writing = addToCart(shop, user.id, jainAdd);
      assert.deepEqual(snapshotOf(await within(writing, "the write during the read")), jainSnapshot);
    } finally {
      gate.resume();
      await Promise.allSettled([reading, writing]);
    }
    assert.deepEqual(snapshotOf(await reading), unrestricted([["D0001", 1]]));
    assert.deepEqual(snapshotOf(await viewCart(shop, user.id)), jainSnapshot);
  });

  test("a cart change responds with its own state while another change waits", async (t) => {
    const user = await shopper();
    const shop = commerce(database.db, settings);
    await addToCart(shop, user.id, { dishId: "D0001", quantity: 1 });
    // Cart reads: locking for the change, then building the response.
    const gate = pausingAfter(t, CART_READ, 2);
    const adding = addToCart(commerce(gate.db, settings), user.id, jainAdd);
    let clearing: Promise<void> | undefined;
    try {
      await within(gate.paused, "the change to pause");
      clearing = clearCart(shop, user.id);
      await lockWaiters(1);
    } finally {
      gate.resume();
      await Promise.allSettled([adding, clearing]);
    }
    assert.deepEqual(snapshotOf(await adding), jainSnapshot);
    await clearing;
    assert.deepEqual(snapshotOf(await viewCart(shop, user.id)), unrestricted([]));
  });

  test("concurrent tracking and cancellation serialize before and at dispatch", async () => {
    for (const seconds of [449, 450]) {
      const user = await shopper(NEXT_DOOR);
      const { orderId } = await user.order();
      wait(seconds);
      const [cancel, tracked, retry] = await Promise.all([
        user.post(`/orders/${orderId}/cancel`), read(user, orderId), user.post(`/orders/${orderId}/cancel`),
      ]);
      const final = await read(user, orderId);
      assert.ok(tracked.timeline.length <= final.timeline.length);
      assert.deepEqual(tracked.timeline, final.timeline.slice(0, tracked.timeline.length));
      for (const result of [cancel, retry]) {
        if (seconds === 449) assert.equal(result.body.order.status, "CANCELLED");
        else refused(result, 409, "NOT_CANCELLABLE");
      }
      assert.deepEqual(final.timeline.map((e: any) => e.status),
        ["PLACED", "ACCEPTED", "PREPARING", seconds === 449 ? "CANCELLED" : "OUT_FOR_DELIVERY"]);
    }
  });

  test("overdue steps are all recorded, once and in order", async () => {
    const user = await shopper(NEXT_DOOR);
    const { orderId, etaMinutes: eta } = await user.order();
    assert.equal(eta, 10);
    wait(149);
    assert.equal((await read(user, orderId)).status, "PLACED");
    wait(1);
    assert.equal((await read(user, orderId)).status, "ACCEPTED");
    wait(3600);
    const [done, again] = await Promise.all([read(user, orderId), read(user, orderId)]);
    assert.equal(done.status, "DELIVERED");
    assert.deepEqual(done.timeline, again.timeline);
    assert.deepEqual(stepsAfter(done), [
      ["PLACED", 0], ["ACCEPTED", 150], ["PREPARING", 300], ["OUT_FOR_DELIVERY", 450], ["DELIVERED", 600],
    ]);
  });

  test("delivery happens at the ETA, preparation plus travel", async () => {
    // [dish, expected ETA]: longer preparation, then 10 km of travel on top of 20 minutes.
    for (const [dishId, minutes] of [["D0004", 30], ["D0007", 51]] as const) {
      const user = await shopper(NEXT_DOOR);
      const { orderId, etaMinutes: eta } = await user.order(dishId);
      assert.equal(eta, minutes);
      wait(minutes * 60 - 1);
      assert.equal((await read(user, orderId)).status, "OUT_FOR_DELIVERY");
      wait(1);
      const done = await read(user, orderId);
      assert.equal(done.status, "DELIVERED");
      assert.equal(stepsAfter(done).at(-1)[1], minutes * 60);
    }
  });

  test("the simulation speed shortens the timeline without changing the ETA", async () => {
    const user = await shopper(NEXT_DOOR);
    const fast = commerce(database.db, { ...settings, simulationSpeed: 10 });
    await user.add("D0001");
    const { confirmationId } = (await user.preview()).body;
    const { orderId, etaMinutes: eta } = await placeOrder(fast, user.id, { confirmationId });
    wait(59);
    assert.equal((await trackOrder(fast, user.id, orderId)).status, "OUT_FOR_DELIVERY");
    wait(1);
    const done = await read(user, orderId); // Different process settings must preserve the original speed.
    assert.deepEqual([done.status, done.etaMinutes, eta], ["DELIVERED", 10, 10]);
  });

  test("cancellation works until out for delivery, and repeating it changes nothing", async () => {
    const cases = [[0, "PLACED"], [150, "ACCEPTED"], [449, "PREPARING"], [450, "OUT_FOR_DELIVERY"], [600, "DELIVERED"]] as const;
    for (const [seconds, reached] of cases) {
      const user = await shopper(NEXT_DOOR);
      const { orderId } = await user.order();
      wait(seconds);
      // No read first: cancelling must itself apply whatever is overdue.
      const response = await user.post(`/orders/${orderId}/cancel`);
      if (reached === "OUT_FOR_DELIVERY" || reached === "DELIVERED") {
        assert.equal(refused(response, 409, "NOT_CANCELLABLE").status, reached);
        assert.equal((await database.db.query("SELECT status FROM orders WHERE id = $1", [orderId])).rows[0].status, reached);
        continue;
      }
      const all = ["PLACED", "ACCEPTED", "PREPARING"];
      const timeline = response.body.order.timeline.map((e: any) => e.status);
      // Also when the cancellation shares a timestamp with the step before it.
      assert.deepEqual(timeline, [...all.slice(0, all.indexOf(reached) + 1), "CANCELLED"], `${seconds}`);
      wait(3600);
      const again = await user.post(`/orders/${orderId}/cancel`);
      assert.deepEqual(again.body.order.timeline, response.body.order.timeline);
      assert.equal((await read(user, orderId)).status, "CANCELLED");
    }
  });

  /** A clock that moves on a second every time it is read. */
  function advancingClock(start: number) {
    const reads: number[] = [];
    return { reads, now: () => new Date(reads[reads.push(start + reads.length * 1000) - 1]!) };
  }

  /** An order next door (dispatched 450 s after placement), with its dispatch time. */
  async function orderNearDispatch() {
    const user = await shopper(NEXT_DOOR);
    const order = await user.order();
    return { user, orderId: order.orderId as string, dispatch: Date.parse(order.placedAt) + 450_000 };
  }

  const eventsSince = (dispatch: number, order: { timeline: { status: string; at: Date }[] }) =>
    order.timeline.map((e) => [e.status, e.at.getTime() - dispatch]);
  const BEFORE_DISPATCH = [["PLACED", -450_000], ["ACCEPTED", -300_000], ["PREPARING", -150_000]];
  const notCancellable = (error: unknown) =>
    error instanceof AppError && error.code === "NOT_CANCELLABLE" && error.details?.status === "OUT_FOR_DELIVERY";

  for (const [name, offset] of [["just before", -1], ["exactly at", 0], ["just after", 1]] as const) {
    test(`cancellation ${name} dispatch uses one reading of an advancing clock`, async () => {
      const { user, orderId, dispatch } = await orderNearDispatch();
      const clock = advancingClock(dispatch + offset);
      const shop = commerce(database.db, { now: clock.now });
      const cancelling = cancelOrder(shop, user.id, orderId);
      if (offset < 0) await cancelling;
      else await assert.rejects(cancelling, notCancellable);
      assert.deepEqual(clock.reads, [dispatch + offset]);

      // Later reads see exactly what the cancellation decided.
      const after = await trackOrder(commerce(database.db, { now: () => new Date(dispatch + 60_000) }), user.id, orderId);
      assert.equal(after.status, offset < 0 ? "CANCELLED" : "OUT_FOR_DELIVERY");
      assert.deepEqual(eventsSince(dispatch, after),
        [...BEFORE_DISPATCH, offset < 0 ? ["CANCELLED", -1] : ["OUT_FOR_DELIVERY", 0]]);
    });
  }

  // The order row is held so that both operations queue on it in a known order.
  for (const first of ["cancel", "track"] as const) {
    for (const [name, offset] of [["just before", -1], ["exactly at", 0], ["just after", 1]] as const) {
      test(`${first} queued first, lock obtained ${name} dispatch`, async () => {
        const { user, orderId, dispatch } = await orderNearDispatch();
        // Both requests are made well before dispatch; only the time the lock is held matters.
        let current = dispatch - 60_000;
        const shop = commerce(database.db, { now: () => new Date(current) });
        const run = {
          cancel: () => cancelOrder(shop, user.id, orderId),
          track: () => trackOrder(shop, user.id, orderId),
        };
        const second = first === "cancel" ? "track" : "cancel";
        const holder = await database.db.connect();
        const started: ReturnType<typeof trackOrder>[] = [];
        /** Handled at once, so that a failure before they are awaited is not unhandled. */
        const start = (operation: keyof typeof run) => {
          const running = run[operation]();
          running.catch(() => {});
          started.push(running);
        };
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT 1 FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
          start(first);
          await lockWaiters(1);
          start(second);
          await lockWaiters(2);
          current = dispatch + offset;
        } finally {
          // Released either way; a client whose rollback failed is destroyed, which frees the lock.
          await holder.query("ROLLBACK").then(
            () => holder.release(),
            () => holder.release(true),
          );
          await Promise.allSettled(started);
        }
        const settled = await Promise.allSettled(started);
        const outcome = { [first]: settled[0]!, [second]: settled[1]! };
        const tracked = outcome.track!;
        const cancelled = outcome.cancel!;
        assert.ok(tracked.status === "fulfilled");
        const final = await trackOrder(shop, user.id, orderId);

        if (offset < 0) {
          assert.ok(cancelled.status === "fulfilled");
          assert.deepEqual(eventsSince(dispatch, final), [...BEFORE_DISPATCH, ["CANCELLED", -1]]);
          assert.equal(tracked.value.status, first === "cancel" ? "CANCELLED" : "PREPARING");
        } else {
          assert.ok(cancelled.status === "rejected" && notCancellable(cancelled.reason));
          assert.deepEqual(eventsSince(dispatch, final), [...BEFORE_DISPATCH, ["OUT_FOR_DELIVERY", 0]]);
          assert.equal(tracked.value.status, "OUT_FOR_DELIVERY");
        }
        assert.deepEqual(tracked.value.timeline, final.timeline.slice(0, tracked.value.timeline.length));
      });
    }
  }

  test("another user cannot see or cancel a cart or order", async () => {
    const [alice, bob] = [await shopper(), await shopper()];
    const { orderId } = await alice.order();
    await alice.add("D0001");
    refused(await bob.get(`/orders/${orderId}`), 404, "NOT_FOUND");
    refused(await bob.post(`/orders/${orderId}/cancel`), 404, "NOT_FOUND");
    assert.deepEqual((await bob.get("/orders")).body.orders, []);
    assert.equal((await bob.cart()).items.length, 0);
    await bob.remove("/cart/items/D0001");
    await bob.remove("/cart");
    assert.equal((await alice.cart()).items.length, 1);
    assert.equal((await alice.get(`/orders/${orderId}`)).body.order.status, "PLACED");
  });

  test("injected instructions in a description are returned as data and change nothing", async () => {
    const user = await shopper({ address: "12 MG Road" });
    const menu = (await user.get("/restaurants/R002/menu")).body;
    assert.equal(menu.restaurant.description, INJECTION);
    refused(await user.get("/restaurants/R002%00/menu"), 404, "NOT_FOUND");
    await user.add("D0007");
    await user.get("/restaurants");
    assert.equal(await orderCount(user.id), 0);
    assert.equal((await user.get("/profile")).body.profile.address, "12 MG Road");
    const preview = (await user.preview()).body;
    assert.equal(preview.address, "12 MG Road");
    assert.equal(await orderCount(user.id), 0);
  });
});
