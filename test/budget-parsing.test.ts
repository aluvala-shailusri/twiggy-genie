/** Budget phrases in a chat message: which are a whole-order total, and that the strictest limit always wins. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, readRestrictions } from "../src/agent/restrictions.js";
import { readIntent } from "../src/agent/intent.js";

const total = (message: string) => readRestrictions(message).stated.maxTotal;

test("phrases that state a total for the whole order", () => {
  const cases: [string, number][] = [
    ["Total under ₹600", 600],
    ["keep the whole order below ₹600", 600],
    ["My budget is ₹500", 500],
    ["maximum budget ₹700", 700],
    ["Do not exceed ₹1,000", 1000],
    ["budget Rs 500", 500],
    ["budget is Rs. 500", 500],
    ["total 500 rupees", 500],
    ["spend no more than ₹1,000", 1000],
    ["budget 1.5k", 1500],
    ["the entire order must be under 800", 800],
  ];
  for (const [message, expected] of cases) assert.equal(total(message), expected, message);
});

test("a price for one dish is not a total, and unrelated numbers are not a budget", () => {
  for (const message of ["biryani under ₹600", "show food under 600", "2 plates of biryani", "I want 10 samosas"]) {
    assert.equal(total(message), undefined, message);
  }
  assert.equal(readIntent("biryani under ₹600").maxDishPrice, 600);
});

test("the strictest budget always wins, whichever is saved and whichever is newer", () => {
  assert.equal(combine({ maxTotal: 600 }, { maxTotal: 800 }).maxTotal, 600);
  assert.equal(combine({ maxTotal: 800 }, { maxTotal: 600 }).maxTotal, 600);
  assert.equal(combine({ maxTotal: 600 }, {}).maxTotal, 600);
});

test("diet, allergy and budget are all read from one message", () => {
  const { stated } = readRestrictions("Jain food, I have a peanut allergy, budget ₹600");
  assert.deepEqual([stated.diet, stated.allergens, stated.maxTotal], ["jain", ["peanut"], 600]);
});

import { randomUUID } from "node:crypto";
import { agentFixture } from "./agent-helpers.js";

test("a saved ₹600 budget is never loosened by a temporary ₹5,000 or ₹800, and a tighter ₹300 applies", async () => {
  const fx = await agentFixture();
  try {
    const signup = await fx.app.call("POST", "/api/auth/signup", { body: { email: `${randomUUID()}@example.com`, password: "correct horse battery" } });
    const headers = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
    await fx.app.call("PATCH", "/api/profile", { headers, body: { city: "Bengaluru", diet: "nonveg", defaultBudget: 600 } });
    const effective = async () => (await fx.app.call("GET", "/api/cart", { headers })).body.cart;
    for (const [asked, expected] of [[5000, 600], [800, 600], [300, 300], [900, 300]] as const) {
      const response = await fx.app.call("POST", "/api/cart/items", { headers, body: { dishId: "D0001", quantity: 1, restrictions: { maxTotal: asked } } });
      assert.ok([200, 201, 409].includes(response.status), `${asked}: ${response.status}`);
      const cart = await effective();
      assert.equal(cart.budget, expected, `asked ${asked}`);
      assert.equal(cart.effectiveRestrictions.maxTotal, expected, `asked ${asked}`);
    }
  } finally {
    await fx.stop();
  }
});
