/**
 * Genie's search and ordering quality: a restaurant's name says nothing about its menu, dish type and
 * price are hard filters, "healthy" is judged by dish name only, and an order is never placed by talk.
 * Scripted model, disposable PostgreSQL, synthetic data.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { agentFixture, call, say } from "./agent-helpers.js";

const restaurant = (id: string, name: string, cuisine: string, over: Record<string, unknown> = {}) => ({
  id, name, city: "Bengaluru", cuisine, description: "Synthetic.", lat: 12.97, lng: 77.59, rating: 4.2,
  open_hours: "10:00-23:00", is_open: true, price_band: 2, ...over,
});
const dish = (id: string, restaurantId: string, name: string, price: number, over: Record<string, unknown> = {}) => ({
  id, restaurant_id: restaurantId, name, veg_type: "veg", jain_friendly: false, spice_level: 2, allergens: [] as string[],
  price, prep_minutes: 15, rating: 4.1, ...over,
});

const DATA = {
  restaurants: [
    // Named for biryani, sells only sweets: the real catalog has restaurants like this.
    restaurant("R001", "Biryani Express 31", "Biryani"),
    restaurant("R002", "Dum House", "Biryani", { rating: 4.6 }),
    restaurant("R003", "Light Bites", "Healthy"),
    restaurant("R004", "Sea Shack", "Seafood"),
    restaurant("R005", "Pune Place", "Biryani", { city: "Pune", lat: 18.52, lng: 73.85 }),
  ],
  dishes: [
    dish("D0001", "R001", "Gulab Jamun", 90),
    dish("D0002", "R001", "Rasmalai", 120, { allergens: ["dairy"] }),
    dish("D0003", "R001", "Chocolate Brownie", 150, { veg_type: "egg", allergens: ["egg", "dairy"] }),
    dish("D0004", "R002", "Hyderabadi Chicken Biryani", 280, { veg_type: "nonveg", rating: 4.7 }),
    dish("D0005", "R002", "Veg Dum Biryani", 220),
    dish("D0006", "R002", "Mutton Biryani", 350, { veg_type: "nonveg" }),
    dish("D0007", "R003", "Quinoa Salad", 250),
    dish("D0008", "R003", "Grilled Chicken Bowl", 290, { veg_type: "nonveg" }),
    dish("D0009", "R003", "Paneer Tikka Salad", 260, { allergens: ["dairy"] }),
    dish("D0010", "R003", "Gulab Jamun", 80),
    dish("D0011", "R004", "Fish Fry", 240, { veg_type: "nonveg", rating: 4.0 }),
    dish("D0012", "R004", "Prawn Curry", 320, { veg_type: "nonveg", allergens: ["shellfish"] }),
    dish("D0013", "R005", "Pune Chicken Biryani", 260, { veg_type: "nonveg" }),
  ],
};

describe("Genie search relevance and natural-language ordering", () => {
  let fx: Awaited<ReturnType<typeof agentFixture>>;
  before(async () => {
    fx = await agentFixture({}, {}, DATA);
  });
  after(() => fx?.stop());

  const names = (turn: { of: (name: string) => any[] }) => turn.of("suggestions").flatMap((event) => event.items.map((item: any) => item.name));

  test("a biryani search returns biryani dishes only, never the desserts of a restaurant named Biryani", async () => {
    const user = await fx.user();
    const turn = await user.send("Can you place a biryani?", [call("search_restaurants", { q: "biryani" }), say("ASK_DISH")]);
    const shown = names(turn);
    assert.deepEqual(shown.sort(), ["Hyderabadi Chicken Biryani", "Mutton Biryani", "Veg Dum Biryani"]);
    const [place] = turn.of("tool_result")[0].result.restaurants;
    assert.equal(place.name, "Dum House");
    assert.ok(turn.of("tool_result")[0].result.restaurants.every((item: any) => item.id !== "R001"));
    assert.match(turn.of("message_delta")[0].text, /^Here are the best matches/);
    assert.match(turn.of("message_delta")[0].text, /Which dish would you like\?/);
    assert.equal((await fx.count("orders", user.id)), 0);
  });

  test("searching for a restaurant's name does not make its sweets look like biryani", async () => {
    const user = await fx.user();
    const turn = await user.send("Can you place a biryani?", [call("search_restaurants", { q: "Biryani Express" }), say("NONE")]);
    assert.deepEqual(turn.of("tool_result")[0].result.restaurants, []);
    const text = turn.of("message_delta")[0].text as string;
    assert.match(text, /no dishes in the catalog that match/);
    assert.match(text, /not substituted anything else/);
    assert.ok(!/Gulab|Rasmalai|Brownie/.test(text));
    assert.deepEqual(turn.of("suggestions"), []);
  });

  test("the restaurant filter is explicit: its whole menu comes back only when it is asked for by name", async () => {
    const user = await fx.user();
    const turn = await user.send("What does Biryani Express sell?", [call("search_restaurants", { restaurantName: "Biryani Express" }), say("NONE")]);
    assert.deepEqual(names(turn).sort(), ["Chocolate Brownie", "Gulab Jamun", "Rasmalai"]);
  });

  test("non-veg under ₹300 returns only non-vegetarian dishes at or below ₹300, even when the model forgets the filters", async () => {
    const user = await fx.user();
    const turn = await user.send("Can you suggest a non-veg item under 300?", [call("search_restaurants", { q: "non-veg item" }), say("NONE")]);
    const items = turn.of("suggestions")[0].items;
    assert.deepEqual(items.map((item: any) => item.name).sort(), ["Fish Fry", "Grilled Chicken Bowl", "Hyderabadi Chicken Biryani"]);
    assert.ok(items.every((item: any) => item.vegType === "nonveg" && item.price <= 300));
    assert.ok(!turn.of("message_delta")[0].text.includes("Gulab"));
  });

  test("a model's wrong dish type is corrected by what the user said", async () => {
    const user = await fx.user();
    const turn = await user.send("non-veg under ₹300 please", [call("search_restaurants", { vegType: "veg", maxDishPrice: 5000 }), say("NONE")]);
    assert.ok(turn.of("suggestions")[0].items.every((item: any) => item.vegType === "nonveg" && item.price <= 300));
  });

  test("healthy lunch picks light dishes by name and invents no nutrition claims; desserts never qualify", async () => {
    const user = await fx.user();
    const turn = await user.send("Show me healthy lunch options", [call("search_restaurants", { q: "healthy lunch" }), say("NONE")]);
    assert.deepEqual(names(turn).sort(), ["Grilled Chicken Bowl", "Paneer Tikka Salad", "Quinoa Salad"]);
    const text = turn.of("message_delta")[0].text as string;
    assert.match(text, /The catalog has no nutrition information/);
    assert.ok(!/calorie|protein|low[- ]fat|kcal/i.test(text));
  });

  test("saved allergens and diet are hard limits that a request cannot relax", async () => {
    const user = await fx.user({ city: "Bengaluru", diet: "veg", allergens: ["dairy"] });
    const veg = await user.send("show me a non-veg dish", [call("search_restaurants", { vegType: "nonveg" }), say("NONE")]);
    assert.deepEqual(veg.of("suggestions"), []);
    assert.match(veg.of("message_delta")[0].text, /your veg diet and excluding dairy/);
    const salad = await user.send("any salad", [call("search_restaurants", { q: "salad" }), say("NONE")]);
    assert.deepEqual(names(salad), ["Quinoa Salad"]); // the paneer salad lists dairy
  });

  test("another city's dishes are not offered", async () => {
    const user = await fx.user();
    const turn = await user.send("chicken biryani", [call("search_restaurants", { q: "chicken biryani" }), say("NONE")]);
    assert.ok(!names(turn).includes("Pune Chicken Biryani"));
  });

  test("the same read made twice in a turn is asked once", async () => {
    const user = await fx.user();
    const turn = await user.send("find biryani", [
      call("search_restaurants", { q: "biryani" }),
      call("search_restaurants", { q: "biryani" }),
      say("ASK_DISH"),
    ]);
    assert.equal(turn.of("tool_start").length, 1);
    assert.equal(turn.of("complete").length, 1);
  });

  test("a chicken biryani under ₹300 goes from search, to a chosen dish, to an approval card, and is placed only by the button", async () => {
    const user = await fx.user();
    const found = await user.send("I want a chicken biryani under ₹300 in Bengaluru", [
      call("search_restaurants", { q: "chicken biryani", city: "Bengaluru", maxDishPrice: 300 }),
      say("ASK_DISH"),
    ]);
    assert.deepEqual(names(found), ["Hyderabadi Chicken Biryani"]);
    assert.equal(await fx.count("orders", user.id), 0);

    // Naming "order" in a message changes nothing by itself.
    await user.send("can I order that?", [say("NONE")]);
    assert.equal(await fx.count("orders", user.id), 0);

    const chosen = await user.send("the first one, please order it", [
      call("add_to_cart", { dishId: "D0004", quantity: 1 }),
      call("preview_order"),
      say("NONE"),
    ]);
    const [approval] = chosen.of("approval_required");
    assert.ok(approval, "a preview card is shown");
    assert.match(chosen.of("message_delta")[0].text, /This order has not been placed yet/);
    assert.equal(await fx.count("orders", user.id), 0);

    const placed = await user.decide(approval);
    assert.equal(placed.status, 200);
    assert.equal(await fx.count("orders", user.id), 1);
    // A second press places nothing more.
    await user.decide(approval);
    assert.equal(await fx.count("orders", user.id), 1);
  });

  test("stored replies keep their dish cards after a reload, and carry no raw model output", async () => {
    const user = await fx.user();
    await user.send("find biryani", [call("search_restaurants", { q: "biryani" }), say("ASK_DISH")]);
    const history = await fx.app.call("GET", `/api/chat/conversations/${user.conversationId}`, { headers: user.headers });
    const answer = history.body.messages.at(-1);
    assert.ok(answer.suggestions.length >= 1);
    assert.deepEqual(Object.keys(answer.suggestions[0]).sort(), ["dishId", "name", "price", "rating", "restaurantId", "restaurantName", "vegType"]);
    assert.ok(!JSON.stringify(fx.model.requests.at(-1)!.contents).includes('"suggest"'));
  });
});

describe("a fresh chat does not talk about old orders, and an add request is explained", () => {
  let fx: Awaited<ReturnType<typeof agentFixture>>;
  before(async () => {
    fx = await agentFixture({}, {}, DATA);
  });
  after(() => fx?.stop());

  test("an old order is mentioned only when the message asks about orders", async () => {
    const user = await fx.user();
    const card = await user.preview("D0001", 1);
    assert.equal((await user.decide(card)).status, 200);
    const fresh = await user.send("show me a quinoa salad", [call("search_restaurants", { q: "quinoa salad" }), say("NONE")]);
    assert.ok(!/most recent order|recorded as/i.test(fresh.of("message_delta").map((d) => d.text).join("")));
    const greeting = await user.send("hi", [say("GREETING")]);
    assert.ok(!/most recent order|recorded as/i.test(greeting.of("message_delta").map((d) => d.text).join("")));
    const asked = await user.send("where is my order?", [say("NONE")]);
    assert.match(asked.of("message_delta").map((d) => d.text).join(""), /most recent order/i);
  });

  test("when asked to add 'the best' dish, Genie says it has not added one and what it needs", async () => {
    const user = await fx.user();
    const turn = await user.send("add the best biryani", [call("search_restaurants", { q: "biryani" }), say("NONE")]);
    const text = turn.of("message_delta").map((d) => d.text).join("");
    assert.match(text, /not added anything to your cart yet/);
    assert.match(text, /Tell me which one/);
    const cart = await fx.database.db.query("SELECT count(*)::int AS n FROM cart_items WHERE user_id = $1", [user.id]);
    assert.equal(cart.rows[0].n, 0);
  });
});
