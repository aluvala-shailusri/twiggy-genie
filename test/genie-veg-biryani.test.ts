/**
 * Veg biryani on the official dataset (read-only, never modified): what Genie says for each profile.
 * Scripted model, disposable PostgreSQL. The model's search call is what Gemini sends for these prompts.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentFixture, call, say } from "./agent-helpers.js";

const dir = fileURLToPath(new URL("../../twiggy_genie_v1/", import.meta.url));
const read = async (file: string) => JSON.parse(await readFile(dir + file, "utf8"));

// The official dataset is not part of the repository; without it these tests are skipped, not failed.
describe("Genie veg biryani search on the official catalog", { skip: !existsSync(dir) && "official dataset not present" }, () => {
  let fx: Awaited<ReturnType<typeof agentFixture>>;
  before(async () => {
    fx = await agentFixture({}, {}, { restaurants: await read("restaurants.json"), dishes: await read("dishes.json") });
  });
  after(() => fx?.stop());

  const ask = (profile: Record<string, unknown>, message: string) =>
    fx.user(profile).then((user) => user.send(message, [call("search_restaurants", { q: "veg biryani" }), say("NONE")]));
  const text = (turn: Awaited<ReturnType<typeof ask>>) => turn.of("message_delta").map((d) => d.text).join("");

  for (const cap of [300, 500]) {
    test(`veg diet in Hyderabad: veg biryani under ₹${cap} is found, all veg and within the cap`, async () => {
      const turn = await ask({ city: "Hyderabad", diet: "veg" }, `show me available veg biryani under ${cap}`);
      const items = turn.of("suggestions")[0].items;
      assert.ok(items.length > 0, text(turn));
      assert.ok(items.every((i: any) => i.vegType === "veg" && i.price <= cap && /biryani/i.test(i.name)));
      assert.match(text(turn), /Here are the best matches/);
      assert.ok(turn.of("tool_result")[0].result.restaurants.length > 0);
    });
  }

  test("a city without veg biryani says so and does not change the city", async () => {
    const turn = await ask({ city: "Bengaluru", diet: "veg" }, "I want to order veg biryani under 300");
    assert.deepEqual(turn.of("suggestions"), []);
    assert.equal(turn.of("tool_result")[0].result.city, "Bengaluru");
    assert.match(text(turn), /no dishes in the catalog that match in Bengaluru at or under ₹300/);
    assert.match(text(turn), /not changed your city, budget, diet or allergens/);
    assert.equal(turn.of("tool_result")[0].result.restaurants.length, 0);
  });

  test("a tree-nut allergy in the profile excludes every veg biryani, and the reply says why", async () => {
    const turn = await ask({ city: "Hyderabad", diet: "veg", allergens: ["tree_nut"] }, "show me available veg biryani under 500");
    assert.deepEqual(turn.of("suggestions"), []);
    assert.match(text(turn), /in Hyderabad at or under ₹500.*Applied to every search: your veg diet and excluding tree_nut/);
  });
});
