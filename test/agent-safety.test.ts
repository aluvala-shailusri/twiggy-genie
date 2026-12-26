/**
 * Regressions for the third independent audit: the user-level food safety policy, uncertain
 * language, operation identity and intent. Scripted model, disposable PostgreSQL.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import type { OpenTools } from "../src/agent/tools.js";
import { migrate } from "../src/db/migrate.js";
import { agentFixture, call, lastResponses, say, type Step } from "./agent-helpers.js";
import { within } from "./helpers.js";

type Result = ReturnType<Awaited<ReturnType<OpenTools>>["call"]>;
let fault: ((name: string, real: () => Result) => Result) | undefined;
const wrapTools = (open: OpenTools): OpenTools => async (...opening) => {
  const session = await open(...opening);
  return {
    ...session,
    call(name, args) {
      const real = () => session.call(name, args);
      return fault ? fault(name, real) : real();
    },
  };
};

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};

/** Holds the next call of one tool until released. */
function pause(tool: string) {
  const arrived = gate();
  const resume = gate();
  fault = async (name, real) => {
    if (name === tool) {
      fault = undefined;
      arrived.open();
      await resume.opened;
    }
    return real();
  };
  return { arrived: within(arrived.opened, tool), resume: resume.open };
}

describe("third audit regressions", () => {
  let fx: Awaited<ReturnType<typeof agentFixture>>;
  before(async () => {
    fx = await agentFixture({ wrapTools });
  });
  afterEach(() => {
    const unused = fx.model.script.length;
    fx.model.script.length = 0;
    fault = undefined;
    assert.equal(unused, 0, "scripted model replies were left unused");
  });
  after(() => fx?.stop());

  type User = Awaited<ReturnType<typeof fx.user>>;
  type Extra = Parameters<User["send"]>[2];
  const quantity = async (user: User, dishId = "D0001") =>
    ((
      await fx.database.db.query("SELECT quantity FROM cart_items WHERE user_id = $1 AND dish_id = $2", [user.id, dishId])
    ).rows[0]?.quantity ?? 0) as number;
  const reply = (turn: Awaited<ReturnType<User["send"]>>) => (turn.of("message_delta")[0]?.text ?? "") as string;
  const rest = (user: User, method: string, path: string, body?: unknown) =>
    fx.app.call(method, `/api${path}`, { headers: user.headers, ...(body === undefined ? {} : { body }) });
  const settings = async (user: User) => (await rest(user, "GET", "/safety-settings")).body.settings;
  const save = async (user: User, change: Record<string, unknown> = {}) => {
    const current = await settings(user);
    return rest(user, "PUT", "/safety-settings", {
      version: current.version,
      diet: current.diet,
      allergens: current.allergens,
      acceptUnchecked: current.unsupported,
      ...change,
    });
  };

  async function searched(profile?: Record<string, unknown>) {
    const user = await fx.user(profile);
    await user.send("show me food", [call("search_restaurants"), say("NONE")]);
    return user;
  }

  /** One message in which the model tries one change. */
  async function tries(user: User, message: string, args: Record<string, unknown>, extra?: Extra) {
    let response: any;
    const turn = await user.send(
      message,
      [call("add_to_cart", args), (req) => ((response = lastResponses(req)[0]), [{ text: "NONE" }])],
      extra,
    );
    return { turn, error: response?.error?.error as string | undefined };
  }
  const add = (dishId: string) => ({ dishId, quantity: 1 });

  /**
   * An addition that another turn overtakes. The turns share one script, so the outcome is read from
   * the stream and not from what the model was told.
   */
  async function overtaken(user: User, dishId: string, message: string) {
    const paused = pause("add_to_cart");
    const adding = user.send("add " + dishId, [call("add_to_cart", add(dishId)), say("NONE")]);
    await paused.arrived;
    fx.model.script.unshift(say("NONE"));
    await user.send(message, [], { to: await user.conversation() });
    paused.resume();
    return (await adding).of("tool_result")[0].result.error as string | undefined;
  }

  // ------------------------------------------------------------------ one policy per user

  test("an allergy stated in one conversation binds every other one, and the REST cart", async () => {
    const user = await searched();
    await user.send("I am allergic to peanuts", [say("NONE")]);
    const elsewhere = await user.conversation();
    await user.send("show me food", [call("search_restaurants"), say("NONE")], { to: elsewhere });
    assert.equal((await tries(user, "add D0002", add("D0002"), { to: elsewhere })).error, "ALLERGEN_BLOCKED");
    assert.equal((await rest(user, "POST", "/cart/items", add("D0002"))).body.error, "ALLERGEN_BLOCKED");
    // Clearing the cart does not clear the user's safety policy.
    await rest(user, "DELETE", "/cart");
    assert.equal((await rest(user, "POST", "/cart/items", add("D0002"))).body.error, "ALLERGEN_BLOCKED");
  });

  test("a policy change in another conversation stops an addition already on its way", async () => {
    const user = await searched();
    assert.equal(await overtaken(user, "D0002", "No peanuts please"), "ALLERGEN_BLOCKED");
    assert.equal(await quantity(user, "D0002"), 0);
  });

  test("an unresolved requirement raised elsewhere stops an addition already on its way", async () => {
    const user = await searched();
    assert.equal(await overtaken(user, "D0001", "I have a nut allergy"), "RESTRICTION_UNRESOLVED");
    assert.equal(await quantity(user), 0);
  });

  test("a confirmation priced before a new requirement cannot be ordered by any route", async () => {
    const user = await fx.user();
    await rest(user, "POST", "/cart/items", add("D0001"));
    const preview = await rest(user, "POST", "/orders/preview", {});
    await user.send("I have a nut allergy", [say("NONE")]);
    const placed = await rest(user, "POST", "/orders", { confirmationId: preview.body.confirmationId });
    assert.equal(placed.body.error, "CONFIRMATION_STALE");
    assert.equal(await fx.count("orders", user.id), 0);
  });

  test("an approval does not survive a requirement stated in another conversation", async () => {
    const user = await fx.user();
    const approval = await user.preview("D0002");
    await user.send("I am allergic to peanuts", [say("NONE")], { to: await user.conversation() });
    assert.equal((await user.decide(approval)).status, 409);
    assert.equal(await fx.count("orders", user.id), 0);
  });

  // ------------------------------------------------------------------ structured settings

  test("an ambiguity is cleared only by confirming the structured settings", async () => {
    const user = await searched();
    await user.send("I have a nut allergy", [say("NONE")]);
    // Naming one kind in chat does not say the other is fine.
    assert.equal((await tries(user, "I am allergic to peanuts", add("D0001"))).error, "RESTRICTION_UNRESOLVED");
    const open = await settings(user);
    assert.ok(open.unresolved.includes("nuts"));
    assert.deepEqual(open.allergens, ["peanut"]);
    assert.equal((await save(user, { allergens: ["peanut", "tree_nut"] })).status, 200);
    assert.equal((await tries(user, "add D0001", add("D0001"))).error, undefined);
    assert.equal((await tries(user, "add D0002", add("D0002"))).error, "ALLERGEN_BLOCKED");
    // Saying again what was confirmed does not ask again.
    assert.equal((await tries(user, "I am allergic to peanuts, add D0001", add("D0001"))).error, undefined);
  });

  test("saving needs the current version, and every removal named", async () => {
    const user = await fx.user();
    const first = await save(user, { diet: "jain", allergens: ["peanut", "soy"] });
    assert.equal(first.status, 200, first.text);
    const stale = await save(user, { version: 0 });
    assert.equal(stale.body.error, "SAFETY_SETTINGS_CHANGED");
    const weaker = await save(user, { diet: "veg", allergens: ["soy"] });
    assert.equal(weaker.body.error, "REMOVAL_NOT_CONFIRMED");
    assert.deepEqual(weaker.body.removals, ["diet", "peanut"]);
    assert.deepEqual((await settings(user)).allergens, ["peanut", "soy"]);
    const confirmed = await save(user, { diet: "veg", allergens: ["soy"], confirmRemovals: ["diet", "peanut"] });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal((await rest(user, "PUT", "/safety-settings", { version: 0, diet: null, allergens: ["kiwi"] })).status, 400);
    assert.equal((await fx.app.call("GET", "/api/safety-settings")).status, 401);
  });

  test("saved profile restrictions hold whatever the settings say", async () => {
    const user = await fx.user({ city: "Bengaluru", diet: "veg", allergens: ["peanut"] });
    assert.equal((await save(user, { diet: null, allergens: [] })).status, 200);
    assert.equal((await rest(user, "POST", "/cart/items", add("D0002"))).body.error, "ALLERGEN_BLOCKED");
    assert.equal((await rest(user, "POST", "/cart/items", add("D0004"))).body.error, "DIET_BLOCKED");
  });

  test("vegetarian, vegan and Jain stay different things", async () => {
    const veg = await fx.user();
    await veg.send("I am vegetarian", [say("NONE")]);
    assert.equal((await settings(veg)).diet, "veg");
    const jain = await fx.user();
    await jain.send("Jain food only", [say("NONE")]);
    assert.equal((await settings(jain)).diet, "jain");
    await jain.send("I am vegetarian", [say("NONE")]);
    assert.equal((await settings(jain)).diet, "jain");
    const vegan = await fx.user();
    await vegan.send("I am vegan", [say("NONE")]);
    const held = await settings(vegan);
    assert.deepEqual([held.diet, held.unsupported], ["veg", ["vegan"]]);
  });

  // ------------------------------------------------------------------ other languages

  for (const message of [
    "मुझे मूंगफली से एलर्जी है",
    "मैं सिर्फ जैन खाना खाता हूँ",
    "Please add dosa, लेकिन मूंगफली नहीं",
    "mujhe moongphali se allergy hai",
    "mujhe peanut aur til se allergy hai",
  ]) {
    test(`'${message}' is not acted on until the settings are confirmed`, async () => {
      const user = await searched();
      const { turn, error } = await tries(user, message, add("D0001"));
      assert.equal(error, "RESTRICTION_UNRESOLVED");
      assert.equal(await quantity(user), 0);
      assert.match(reply(turn), /may not have understood/i);
      assert.ok(turn.of("restriction_clarification_required")[0].unresolved.length);
    });
  }

  test("a user who confirms settings for other languages is not asked again for the script", async () => {
    const user = await searched();
    await tries(user, "एक डोसा जोड़ो", add("D0001"));
    assert.equal((await save(user, { otherLanguagesCovered: true })).status, 200);
    assert.equal((await tries(user, "एक डोसा जोड़ो", add("D0001"))).error, undefined);
    assert.equal(await quantity(user), 1);
  });

  test("the model can pause changes for a requirement the server cannot read, before they run", async () => {
    const user = await searched();
    let responses: any[] = [];
    const turn = await user.send("mujhe moongphali bilkul nahi chahiye, tabiyat kharab hoti hai. D0001 daalo", [
      () => [
        { functionCall: { id: "a", name: "add_to_cart", args: add("D0001") } },
        { functionCall: { id: "b", name: "flag_food_requirement", args: {} } },
      ],
      (req) => ((responses = lastResponses(req)), [{ text: "NONE" }]),
    ]);
    assert.equal(responses[0].error.error, "RESTRICTION_UNRESOLVED");
    assert.equal(await quantity(user), 0);
    assert.match(reply(turn), /may not have understood/i);
  });

  test("a pause the model asks for holds even when the rest of its reply is rejected", async () => {
    const user = await searched();
    await user.send("moongphali mat dena", [
      () => [
        { functionCall: { id: "a", name: "place_order", args: {} } },
        { functionCall: { id: "b", name: "flag_food_requirement", args: {} } },
      ],
      say("NONE"),
    ]);
    assert.deepEqual((await settings(user)).unresolved, ["assistant_flagged"]);
  });

  test("contact details are not kept in a requirement's label", async () => {
    const user = await fx.user();
    await user.send("without calling 98765 43210", [say("NONE")]);
    const kept = JSON.stringify(await settings(user)) + fx.model.requests.at(-1)!.system;
    assert.doesNotMatch(kept, /98765/);
  });

  test("an unrecognised statement is never reported as understood", async () => {
    const user = await searched();
    const { turn } = await tries(user, "moongphali mat dena", add("D0001"));
    assert.doesNotMatch(reply(turn), /moongphali|peanut/i);
    assert.match(reply(turn), /food settings in force: none/i);
    assert.match(reply(turn), /may not have been understood/i);
  });

  // ------------------------------------------------------------------ operation identity

  test("one operation runs once, whatever message ID or conversation retries it", async () => {
    const user = await searched();
    const operationId = randomUUID();
    assert.equal((await tries(user, "add D0001", add("D0001"), { operationId })).error, undefined);
    assert.equal((await tries(user, "add D0001", add("D0001"), { operationId })).error, "DUPLICATE_OPERATION");
    // Nor may a retry that chose another dish add to it.
    await user.send("show me food", [call("search_restaurants"), say("NONE")]);
    assert.equal((await tries(user, "add D0001", add("D0005"), { operationId })).error, "DUPLICATE_OPERATION");
    const to = await user.conversation();
    await user.send("show me food", [call("search_restaurants"), say("NONE")], { to });
    const again = await tries(user, "add D0001", add("D0001"), { operationId, to });
    assert.equal(again.error, "DUPLICATE_OPERATION");
    assert.match(reply(again.turn), /already carried out/i);
    assert.deepEqual([await quantity(user), await quantity(user, "D0005")], [1, 0]);
    // A reduction is one operation too.
    await tries(user, "add one more", add("D0001"));
    const less = randomUUID();
    const reduced = await tries(user, "one fewer", { dishId: "D0001", setQuantity: 1 }, { operationId: less });
    const [fewer] = reduced.turn.of("cart_replacement_confirmation_required");
    const confirmed = await fx.app.call("POST", `/api/chat/conversations/${user.conversationId}/cart-proposals/${fewer.proposalId}`, {
      headers: user.headers,
      body: { decision: "confirm" },
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    await tries(user, "add one", add("D0001"));
    await tries(user, "one fewer", { dishId: "D0001", setQuantity: 1 }, { operationId: less });
    assert.equal(await quantity(user), 2);
  });

  test("new operations, a refused one, and another user's are all carried out", async () => {
    const user = await searched();
    await tries(user, "add D0001", add("D0001"), { operationId: randomUUID() });
    await tries(user, "add D0001", add("D0001"), { operationId: randomUUID() });
    assert.equal(await quantity(user), 2);
    const operationId = randomUUID();
    await rest(user, "PATCH", "/profile", { allergens: ["peanut"] });
    assert.equal((await tries(user, "add D0002", add("D0002"), { operationId })).error, "ALLERGEN_BLOCKED");
    await rest(user, "PATCH", "/profile", { allergens: [] });
    assert.equal((await tries(user, "add D0002", add("D0002"), { operationId })).error, undefined);
    const other = await searched();
    assert.equal((await tries(other, "add D0001", add("D0001"), { operationId })).error, undefined);
  });

  // ------------------------------------------------------------------ intent

  for (const message of ["I don't want the dosa", "don't add the chicken curry", "do not include that one"]) {
    test(`'${message}' is shopping, not a food requirement`, async () => {
      const user = await searched();
      const turn = await user.send(message, [say("NONE")]);
      assert.equal(turn.of("restriction_clarification_required").length, 0, reply(turn));
      const after = await settings(user);
      assert.deepEqual([after.allergens, after.unsupported, after.unresolved], [[], [], []]);
    });
  }

  test("'Do not add anything else' refuses additions and still allows removal", async () => {
    const user = await searched();
    await tries(user, "add D0001", add("D0001"));
    await tries(user, "add D0005", add("D0005"));
    assert.equal((await tries(user, "Do not add anything else", add("D0001"))).error, "CART_CHANGES_STOPPED");
    assert.equal(await quantity(user), 1);
    const removal = await tries(user, "don't add anything else, remove D0001", { dishId: "D0001", setQuantity: 0 });
    assert.equal(removal.error, "CONFIRMATION_REQUIRED");
    const [fewer] = removal.turn.of("cart_replacement_confirmation_required");
    const confirmed = await fx.app.call("POST", `/api/chat/conversations/${user.conversationId}/cart-proposals/${fewer.proposalId}`, {
      headers: user.headers,
      body: { decision: "confirm" },
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(await quantity(user), 0);
    assert.equal((await tries(user, "Don't change my cart", { dishId: "D0005", setQuantity: 0 })).error, "CART_CHANGES_STOPPED");
    // The next instruction is the user's own again.
    assert.equal((await tries(user, "add D0001", add("D0001"))).error, undefined);
  });

  test("a stop in one conversation halts an addition already on its way in another", async () => {
    const user = await searched();
    assert.equal(await overtaken(user, "D0001", "do not add anything else"), "CART_CHANGES_STOPPED");
    assert.equal(await quantity(user), 0);
  });

  test("'don't order it' withdraws the approval card", async () => {
    const user = await fx.user();
    const approval = await user.preview();
    await user.send("don't order it", [say("NONE")]);
    assert.equal((await user.decide(approval)).status, 409);
    assert.equal(await fx.count("orders", user.id), 0);
  });

  // ------------------------------------------------------------------ upgrade

  test("requirements kept on conversations before the upgrade are carried into the policy", async () => {
    const user = await fx.user();
    const { db } = fx.database;
    await db.query("UPDATE agent_conversations SET restrictions = $2 WHERE id = $1", [
      user.conversationId,
      { diet: "jain", allergens: ["soy"], unresolved: ["kiwi"] },
    ]);
    await db.query("DROP TABLE safety_policies, agent_operations");
    await db.query("DELETE FROM schema_migrations WHERE name IN ('005_safety_policy.sql', '006_operation_ledger.sql', '007_operation_actions.sql')");
    await migrate(db);
    const carried = await settings(user);
    assert.deepEqual([carried.diet, carried.allergens, carried.unresolved], ["jain", ["soy"], ["kiwi"]]);
    assert.equal((await rest(user, "POST", "/cart/items", add("D0007"))).body.error, "ALLERGEN_BLOCKED");
  });
});
