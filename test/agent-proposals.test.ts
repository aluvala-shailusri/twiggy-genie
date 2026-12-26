/**
 * SEC-01: the assistant only proposes to replace or empty a cart; the user's own request does it.
 * Real HTTP routes, scripted model, disposable PostgreSQL.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import type { Part } from "../src/agent/provider.js";
import { agentFixture, call, lastResponses, say, type Step } from "./agent-helpers.js";

describe("cart replacement proposals", () => {
  let fx: Awaited<ReturnType<typeof agentFixture>>;
  before(async () => {
    fx = await agentFixture();
  });
  afterEach(() => {
    const unused = fx.model.script.length;
    fx.model.script.length = 0;
    assert.equal(unused, 0, "scripted model replies were left unused");
  });
  after(() => fx?.stop());

  type User = Awaited<ReturnType<typeof fx.user>>;
  type Turn = Awaited<ReturnType<User["send"]>>;
  const rows = async (sql: string, values: unknown[]) => (await fx.database.db.query(sql, values)).rows;
  const cart = async (user: User) =>
    Object.fromEntries(
      (await rows("SELECT dish_id, quantity FROM cart_items WHERE user_id = $1", [user.id])).map((row) => [
        row.dish_id,
        row.quantity,
      ]),
    ) as Record<string, number>;
  const rest = (user: User, method: string, path: string, body?: unknown) =>
    fx.app.call(method, `/api${path}`, { headers: user.headers, ...(body === undefined ? {} : { body }) });
  const decide = (user: User, proposal: any, decision = "confirm", to = user.conversationId) =>
    rest(user, "POST", `/chat/conversations/${to}/cart-proposals/${proposal.proposalId}`, { decision });
  const batch =
    (...calls: Record<string, unknown>[]): Step =>
    () =>
      calls.map((args): Part => ({ functionCall: { id: randomUUID(), name: "add_to_cart", args } }));
  const replaceWith = (dishId = "D0007", quantity = 1) => ({ dishId, quantity, replaceCart: true });
  const proposalOf = (turn: Turn) => turn.of("cart_replacement_confirmation_required")[0] as any;

  /** A cart of one D0001, with the other restaurant's dishes searched up. */
  async function holding(profile?: Record<string, unknown>) {
    const user = await fx.user(profile);
    await user.send("add D0001", [batch({ dishId: "D0001", quantity: 1 }), say("NONE")]);
    await user.send("show me places", [call("search_restaurants"), say("NONE")]);
    return user;
  }

  async function proposed(message = "replace my cart with D0007", calls = [replaceWith()], user?: User) {
    user ??= await holding();
    const turn = await user.send(message, [batch(...calls), say("NONE")]);
    const proposal = proposalOf(turn);
    assert.ok(proposal, turn.text);
    return { user, turn, proposal };
  }

  for (const [what, message] of [
    ["a conditional instruction", "replace my cart with D0007 only if it is cheaper than what I have"],
    ["a cancelled instruction", "replace my cart with D0007. Actually, cancel that, leave it as it is"],
  ] as const) {
    test(`${what} changes nothing, whatever the model asks for`, async () => {
      const { user, proposal } = await proposed(message);
      assert.deepEqual(await cart(user), { D0001: 1 });
      assert.equal((await decide(user, proposal, "keep")).body.proposal.status, "KEPT");
      assert.deepEqual(await cart(user), { D0001: 1 });
    });
  }

  test("a wrong dish is shown before anything happens, and keeping the cart discards it", async () => {
    const { user, turn, proposal } = await proposed("replace my cart with the paneer", [replaceWith("D0007", 2)]);
    assert.deepEqual(
      [proposal.kind, proposal.restaurant.id, proposal.items.map((item: any) => [item.dishId, item.quantity]), proposal.total],
      ["replace", "R002", [["D0007", 2]], 300],
    );
    assert.deepEqual([proposal.current.items[0].dishId, proposal.current.total], ["D0001", 500]);
    assert.match(turn.of("message_delta")[0].text, /proposed removal has not been applied.*2 × Noodles.*₹300/);
    assert.ok(Math.abs(Date.parse(proposal.expiresAt) - fx.clock.now - 5 * 60_000) < 1000);
    assert.equal((await decide(user, proposal, "keep")).status, 200);
    assert.deepEqual(await cart(user), { D0001: 1 });
    assert.equal((await decide(user, proposal)).body.error, "PROPOSAL_NOT_PENDING");
    assert.deepEqual(await cart(user), { D0001: 1 });
  });

  test("confirming writes exactly the stored dishes and quantities, once", async () => {
    const user = await fx.user();
    await user.send("show me places", [call("search_restaurants"), say("NONE")]);
    await user.send("add D0007", [batch({ dishId: "D0007", quantity: 1 }), say("NONE")]);
    const { proposal } = await proposed(
      "two dosas and one peanut rice instead",
      [replaceWith("D0001", 2), replaceWith("D0002", 1)],
      user,
    );
    assert.equal(proposal.total, 1300);
    assert.deepEqual(await cart(user), { D0007: 1 });
    const done = await decide(user, proposal);
    assert.equal(done.status, 200, done.text);
    assert.deepEqual([done.body.proposal.status, done.body.cart.total], ["CONFIRMED", 1300]);
    assert.deepEqual(await cart(user), { D0001: 2, D0002: 1 });
    const again = await decide(user, proposal);
    assert.deepEqual([again.status, again.body.error], [409, "PROPOSAL_NOT_PENDING"]);
    assert.deepEqual(await cart(user), { D0001: 2, D0002: 1 });
  });

  test("two confirmations at once write once", async () => {
    const { user, proposal } = await proposed();
    const both = await Promise.all([decide(user, proposal), decide(user, proposal)]);
    assert.deepEqual(both.map((response) => response.status).sort(), [200, 409]);
    assert.deepEqual(await cart(user), { D0007: 1 });
  });

  test("resending the confirmed request adds nothing more", async () => {
    const user = await holding();
    const operationId = randomUUID();
    const first = await user.send("replace my cart with D0007", [batch(replaceWith()), say("NONE")], { operationId });
    await decide(user, proposalOf(first));
    const again = await user.send("replace my cart with D0007", [batch(replaceWith()), say("NONE")], { operationId });
    assert.equal(again.of("operation_status")[0].status, "COMPLETED", again.text);
    assert.deepEqual(await cart(user), { D0007: 1 });
  });

  test("an expired proposal does nothing", async () => {
    const { user, proposal } = await proposed();
    const now = fx.clock.now;
    fx.clock.now = now + 5 * 60_000 + 1000;
    try {
      assert.equal((await decide(user, proposal)).body.error, "PROPOSAL_EXPIRED");
    } finally {
      fx.clock.now = now;
    }
    assert.equal((await decide(user, proposal)).body.error, "PROPOSAL_NOT_PENDING");
    assert.deepEqual(await cart(user), { D0001: 1 });
  });

  test("another user, or another conversation, cannot confirm it", async () => {
    const { user, proposal } = await proposed();
    const stranger = await holding();
    for (const to of [stranger.conversationId, user.conversationId]) {
      assert.equal((await decide(stranger, proposal, "confirm", to)).status, 404);
      assert.equal((await decide(stranger, proposal, "keep", to)).status, 404);
    }
    assert.equal((await decide(user, proposal, "confirm", await user.conversation())).status, 404);
    assert.equal((await fx.app.call("POST", `/api/chat/conversations/${user.conversationId}/cart-proposals/${proposal.proposalId}`, { body: { decision: "confirm" } })).status, 401);
    assert.deepEqual([await cart(user), await cart(stranger)], [{ D0001: 1 }, { D0001: 1 }]);
    assert.equal((await decide(user, proposal)).status, 200);
  });

  test("a cart changed after the proposal is left alone", async () => {
    const { user, proposal } = await proposed();
    await rest(user, "POST", "/cart/items", { dishId: "D0005", quantity: 1 });
    assert.equal((await decide(user, proposal)).body.error, "CART_CHANGED");
    assert.deepEqual(await cart(user), { D0001: 1, D0005: 1 });
  });

  test("restrictions are checked again at confirmation", async () => {
    const { user, proposal } = await proposed();
    await rest(user, "PATCH", "/profile", { allergens: ["soy"] });
    assert.equal((await decide(user, proposal)).body.error, "ALLERGEN_BLOCKED");
    assert.deepEqual(await cart(user), { D0001: 1 });
  });

  test("a replacement the shop would refuse is not offered", async () => {
    const user = await holding({ city: "Bengaluru", diet: "nonveg", allergens: ["soy"] });
    let answer: any;
    const turn = await user.send("replace my cart with D0007", [
      batch(replaceWith()),
      (request) => ((answer = lastResponses(request)[0]), [{ text: "NONE" }]),
    ]);
    assert.equal(answer.error.error, "ALLERGEN_BLOCKED");
    assert.equal(proposalOf(turn), undefined);
    assert.deepEqual(await cart(user), { D0001: 1 });
  });

  test("a later message withdraws the proposal, and a chat yes confirms nothing", async () => {
    const { user, proposal } = await proposed();
    await user.send("yes, confirm", [say("NONE")]);
    assert.equal((await decide(user, proposal)).body.error, "PROPOSAL_NOT_PENDING");
    assert.deepEqual(await cart(user), { D0001: 1 });
  });

  for (const [what, calls] of [
    ["removing the only line", [{ dishId: "D0001", setQuantity: 0 }]],
    ["removing every line at once", [{ dishId: "D0001", setQuantity: 0 }, { dishId: "D0005", setQuantity: 0 }]],
  ] as const) {
    test(`${what} is proposed, not done`, async () => {
      const user = await holding();
      if (calls.length > 1) await rest(user, "POST", "/cart/items", { dishId: "D0005", quantity: 1 });
      const before = await cart(user);
      const { proposal } = await proposed("empty my cart", [...calls] as any, user);
      assert.deepEqual([proposal.kind, proposal.items, proposal.total], ["clear", [], 0]);
      assert.deepEqual(await cart(user), before);
      const view = await rest(user, "GET", `/chat/conversations/${user.conversationId}`);
      assert.equal(view.body.cartProposal.proposalId, proposal.proposalId);
      assert.equal((await decide(user, proposal)).status, 200);
      assert.deepEqual(await cart(user), {});
    });
  }

  // ------------------------------------------------------------------ SEC-01-A

  const one = (dishId: string, change: Record<string, unknown>) => call("add_to_cart", { dishId, ...change });
  const remove = (dishId: string) => one(dishId, { setQuantity: 0 });
  const reply = (turn: Turn) => turn.of("message_delta")[0].text as string;

  /** Two of D0001 and one Mint (D0005). */
  async function twoLines() {
    const user = await holding();
    await rest(user, "POST", "/cart/items", { dishId: "D0001", quantity: 1 });
    await rest(user, "POST", "/cart/items", { dishId: "D0005", quantity: 1 });
    return user;
  }
  const HELD = { D0001: 2, D0005: 1 };

  /** One pending proposal, and it is the first change asked for. */
  async function onlyFirst(user: User, turn: Turn) {
    const { proposalId, items, current } = proposalOf(turn);
    assert.deepEqual(items.map((item: any) => [item.dishId, item.quantity]), [["D0005", 1]]);
    assert.equal(current.items.length, 2);
    const stored = await rows("SELECT id FROM agent_cart_proposals WHERE user_id = $1 AND state = 'PENDING'", [user.id]);
    assert.deepEqual(stored.map((row) => row.id), [proposalId]);
  }

  test("audit A: sequential removals change nothing, and the first proposal stands", async () => {
    const user = await twoLines();
    const turn = await user.send("remove both", [remove("D0001"), remove("D0005"), say("NONE")]);
    assert.deepEqual(await cart(user), HELD);
    await onlyFirst(user, turn);
    assert.equal(turn.of("tool_result").length, 0);
    assert.match(reply(turn), /proposed removal has not been applied/);
  });

  test("audit B: remove, add, remove cannot replace the cart", async () => {
    const user = await twoLines();
    const turn = await user.send("swap it all", [remove("D0001"), one("D0002", { quantity: 1 }), remove("D0005"), say("NONE")]);
    assert.deepEqual(await cart(user), HELD);
    await onlyFirst(user, turn);
    assert.equal(turn.of("tool_result").length, 0);
  });

  test("the proposal and the cart survive later model calls, up to the limit", async () => {
    const user = await twoLines();
    const turn = await user.send("remove the dosa", [
      remove("D0001"),
      call("view_cart"),
      one("D0002", { quantity: 1 }),
      call("preview_order"),
      remove("D0005"),
    ]);
    assert.equal(turn.of("error")[0].code, "TOOL_ITERATION_LIMIT");
    assert.deepEqual(await cart(user), HELD);
    await onlyFirst(user, turn);
    assert.equal(turn.of("approval_required").length, 0);
    assert.equal((await decide(user, proposalOf(turn))).status, 200);
    assert.deepEqual(await cart(user), { D0005: 1 });
  });

  for (const [what, change, after] of [
    ["removing one item", { setQuantity: 0 }, { D0005: 1 }],
    ["reducing a quantity", { setQuantity: 1 }, { D0001: 1, D0005: 1 }],
  ] as const) {
    test(`${what} needs confirmation`, async () => {
      const user = await twoLines();
      const turn = await user.send("change the dosa", [one("D0001", change), say("NONE")]);
      const proposal = proposalOf(turn);
      assert.equal(proposal.kind, "update");
      assert.deepEqual(await cart(user), HELD);
      assert.match(reply(turn), /proposed removal has not been applied\. To change it to/);
      assert.equal((await decide(user, proposal)).status, 200);
      assert.deepEqual(await cart(user), after);
    });
  }

  test("a removal and an addition in one reply wait together", async () => {
    const user = await twoLines();
    const turn = await user.send("swap the dosa for peanut rice", [
      batch({ dishId: "D0001", setQuantity: 0 }, { dishId: "D0002", quantity: 1 }),
      say("NONE"),
    ]);
    assert.deepEqual(await cart(user), HELD);
    assert.equal((await decide(user, proposalOf(turn))).status, 200);
    assert.deepEqual(await cart(user), { D0002: 1, D0005: 1 });
  });

  test("an addition-only turn needs no confirmation", async () => {
    const user = await twoLines();
    const turn = await user.send("more please", [one("D0001", { setQuantity: 3 }), one("D0002", { quantity: 1 }), say("NONE")]);
    assert.equal(proposalOf(turn), undefined);
    assert.deepEqual(await cart(user), { D0001: 3, D0002: 1, D0005: 1 });
  });

  test("what was committed before a proposal is reported as committed", async () => {
    const user = await twoLines();
    const operationId = randomUUID();
    const turn = await user.send("add peanut rice and drop the mint", [one("D0002", { quantity: 1 }), remove("D0005"), say("NONE")], {
      operationId,
    });
    const proposal = proposalOf(turn);
    assert.deepEqual(await cart(user), { ...HELD, D0002: 1 });
    assert.doesNotMatch(turn.text, /cart has not changed|Nothing has changed/i);
    assert.match(reply(turn), /Already done, separately from the proposal: added 1 × Peanut Rice\./);
    const [status] = turn.of("operation_status");
    assert.deepEqual(
      [status.status, status.pendingProposalId, status.changes.map((change: any) => change.dishId)],
      ["COMPLETED", proposal.proposalId, ["D0002"]],
    );
    const view = await rest(user, "GET", `/chat/conversations/${user.conversationId}`);
    assert.equal(view.body.messages.at(-1).text, reply(turn));

    // Sent again unconfirmed: the removal is not claimed to have happened.
    const again = await user.send("add peanut rice and drop the mint", [say("NONE")], { operationId });
    assert.match(reply(again), /was not confirmed and has not been made/);
  });

  test("an approval card for the unchanged cart is withdrawn", async () => {
    const user = await fx.user();
    const approval = await user.preview("D0001", 2);
    await user.send("just one", [one("D0001", { setQuantity: 1 }), say("NONE")]);
    assert.equal((await user.decide(approval)).body.error, "APPROVAL_NOT_PENDING");
  });

  // ------------------------------------------------------------------ SEC-01-B

  for (const [what, rupees] of [
    ["offsetting price changes", { D0001: 501, D0002: 299 }],
    ["one changed price", { D0001: 499 }],
  ] as const) {
    test(`${what} reject the confirmation`, async () => {
      const { user, proposal } = await proposed("one dosa and one peanut rice instead", [
        replaceWith("D0007"),
      ]).then(async ({ user, proposal }) => {
        await decide(user, proposal);
        return proposed("dosa and peanut rice", [replaceWith("D0001"), replaceWith("D0002")], user);
      });
      assert.equal(proposal.total, 800);
      const price = (id: string, value: number) =>
        fx.database.db.query("UPDATE dishes SET price_paise = $2 WHERE id = $1", [id, value * 100]);
      try {
        for (const [id, value] of Object.entries(rupees)) await price(id, value);
        const refused = await decide(user, proposal);
        assert.deepEqual([refused.status, refused.body.error], [409, "PRICE_CHANGED"]);
        assert.deepEqual(await cart(user), { D0007: 1 });
      } finally {
        await price("D0001", 500);
        await price("D0002", 300);
      }
      // Used up, even once the prices are back.
      assert.equal((await decide(user, proposal)).body.error, "PROPOSAL_NOT_PENDING");
    });
  }

  // ------------------------------------------------------------------ stale proposals and history

  const view = async (user: User) => (await rest(user, "GET", `/chat/conversations/${user.conversationId}`)).body;
  const said = async (user: User) =>
    (await view(user)).messages.filter((message: any) => message.role === "assistant").map((message: any) => message.text) as string[];
  const stored = async (proposal: any) =>
    (await rows("SELECT state, failure FROM agent_cart_proposals WHERE id = $1", [proposal.proposalId]))[0];
  const INSTRUCTIONS = /press Confirm|press Keep my cart|To change it to/;

  test("a cart changed before the final reply: the proposal is not presented", async () => {
    const user = await holding();
    for (const [dishId, quantity] of [["D0001", 1], ["D0002", 3], ["D0005", 4]] as const) {
      await rest(user, "POST", "/cart/items", { dishId, quantity });
    }
    let id = "";
    const turn = await user.send("remove the dosa", [
      call("view_cart"),
      remove("D0001"),
      async () => {
        id = (await rows("SELECT id FROM agent_cart_proposals WHERE user_id = $1", [user.id]))[0].id;
        assert.equal((await rest(user, "POST", "/cart/items", { dishId: "D0003", quantity: 1 })).status, 200);
        return [{ text: "NONE" }];
      },
    ]);
    assert.equal(proposalOf(turn), undefined, turn.text);
    assert.match(reply(turn), /The proposed removal has not been applied\. Your cart changed/);
    assert.doesNotMatch(reply(turn), /cart has not changed|Your cart:/);
    assert.doesNotMatch(reply(turn), INSTRUCTIONS);
    assert.equal((await view(user)).cartProposal, null);
    assert.equal((await said(user)).at(-1), reply(turn));
    assert.deepEqual(await stored({ proposalId: id }), { state: "FAILED", failure: "CART_CHANGED" });
    assert.equal((await decide(user, { proposalId: id })).body.error, "PROPOSAL_NOT_PENDING");
    assert.deepEqual(await cart(user), { D0001: 2, D0002: 3, D0003: 1, D0005: 4 });
  });

  // ------------------------------------------------------------------ COM-01

  for (const [decision, concurrent] of [
    ["confirm", true],
    ["keep", true],
    ["keep", false],
  ] as const) {
    const when = concurrent ? "a cart changed between view_cart and the proposal" : "an unchanged cart";
    test(`${when}: reply and card show the same cart (${decision})`, async () => {
      const user = await holding();
      // holding() already put one D0001 in the cart.
      for (const [dishId, quantity] of [["D0001", 1], ["D0002", 3], ["D0005", 4]] as const) {
        await rest(user, "POST", "/cart/items", { dishId, quantity });
      }
      const total = concurrent ? 2104 : 1904;
      const held = { D0001: 2, D0002: 3, D0005: 4, ...(concurrent ? { D0003: 1 } : {}) };
      let seen = 0;
      const turn = await user.send("remove the dosa", [
        call("view_cart"),
        async (request) => {
          seen = lastResponses(request)[0].result.total;
          if (concurrent) {
            assert.equal((await rest(user, "POST", "/cart/items", { dishId: "D0003", quantity: 1 })).status, 200);
          }
          return [{ functionCall: { id: randomUUID(), name: "add_to_cart", args: { dishId: "D0001", setQuantity: 0 } } }];
        },
        say("NONE"),
      ]);
      assert.equal(seen, 1904);
      const proposal = proposalOf(turn);
      assert.equal(proposal.current.total, total, turn.text);
      assert.equal((await rest(user, "GET", "/cart")).body.cart.total, total);

      const listing = new RegExp(`Your cart: 2 × Plain Dosa.*Total ₹${total}\\.`);
      assert.match(reply(turn), listing);
      assert.equal(reply(turn).includes("Egg Roll"), concurrent);
      if (concurrent) assert.doesNotMatch(reply(turn), /₹1904/);

      // Pending, nothing removed, and the reload says the same.
      assert.deepEqual(await stored(proposal), { state: "PENDING", failure: null });
      assert.deepEqual(await cart(user), held);
      assert.equal((await view(user)).cartProposal.current.total, total);
      assert.equal((await said(user)).at(-1), reply(turn));

      assert.equal((await decide(user, proposal, decision)).status, 200);
      const { D0001: _, ...rest_ } = held;
      assert.deepEqual(await cart(user), decision === "confirm" ? rest_ : held);
      const after = (await said(user)).at(-1)!;
      assert.match(after, decision === "confirm" ? /You confirmed the proposed cart change/ : /You chose to keep your cart/);
      assert.doesNotMatch(after, INSTRUCTIONS);
    });
  }

  test("a cart changed after the reply is shown as such on reload", async () => {
    const user = await twoLines();
    const turn = await user.send("drop the mint", [remove("D0005"), say("NONE")]);
    assert.equal((await said(user)).at(-1), reply(turn));
    await rest(user, "POST", "/cart/items", { dishId: "D0002", quantity: 1 });
    const reloaded = await view(user);
    assert.equal(reloaded.cartProposal, null);
    assert.match(reloaded.messages.at(-1).text, /has not been applied\. Your cart changed/);
    assert.doesNotMatch(reloaded.messages.at(-1).text, INSTRUCTIONS);
    assert.deepEqual(await cart(user), { ...HELD, D0002: 1 });
  });

  /** An addition committed, then a removal proposed. Returns the history before it is resolved. */
  async function awaiting() {
    const user = await twoLines();
    const turn = await user.send("add peanut rice and drop the mint", [
      one("D0002", { quantity: 1 }),
      remove("D0005"),
      say("NONE"),
    ]);
    const before = await view(user);
    assert.equal(before.messages.at(-1).text, reply(turn));
    assert.match(reply(turn), INSTRUCTIONS);
    assert.equal(before.cartProposal.proposalId, proposalOf(turn).proposalId);
    return { user, proposal: proposalOf(turn), before: before.messages as { role: string; text: string }[] };
  }

  async function resolved({ user, proposal, before }: Awaited<ReturnType<typeof awaiting>>, state: string, shows: RegExp) {
    const after = await view(user);
    assert.equal(after.cartProposal, null);
    assert.equal((await stored(proposal)).state, state);
    const at = before.length - 1;
    assert.deepEqual(after.messages.slice(0, at), before.slice(0, at));
    const text = after.messages[at].text as string;
    assert.match(text, shows);
    assert.match(text, /Already done, separately from the proposal: added 1 × Peanut Rice\./);
    assert.doesNotMatch(text, INSTRUCTIONS);
    return after.messages as { role: string; text: string }[];
  }

  test("after confirming, the history says so", async () => {
    const it = await awaiting();
    assert.equal((await decide(it.user, it.proposal)).status, 200);
    await resolved(it, "CONFIRMED", /You confirmed the proposed cart change, and it was applied\./);
  });

  test("after keeping the cart, the history says so", async () => {
    const it = await awaiting();
    await decide(it.user, it.proposal, "keep");
    await resolved(it, "KEPT", /has not been applied\. You chose to keep your cart\./);
  });

  test("after a refused confirmation, the history gives the reason", async () => {
    const it = await awaiting();
    const price = (value: number) => fx.database.db.query("UPDATE dishes SET price_paise = $1 WHERE id = 'D0001'", [value]);
    try {
      await price(49_900);
      assert.equal((await decide(it.user, it.proposal)).body.error, "PRICE_CHANGED");
    } finally {
      await price(50_000);
    }
    await resolved(it, "FAILED", /has not been applied\. It could not be confirmed \(PRICE_CHANGED\)/);
  });

  test("after expiry, the history says so", async () => {
    const it = await awaiting();
    const now = fx.clock.now;
    fx.clock.now = now + 5 * 60_000 + 1000;
    try {
      await resolved(it, "EXPIRED", /has not been applied\. The proposal expired/);
    } finally {
      fx.clock.now = now;
    }
  });

  test("a superseded proposal is withdrawn in history, and only the newer one is actionable", async () => {
    const it = await awaiting();
    const turn = await it.user.send("drop the dosa instead", [remove("D0001"), say("NONE")]);
    const after = await view(it.user);
    const texts = after.messages.filter((message: any) => message.role === "assistant").map((message: any) => message.text);
    assert.match(texts.at(-2), /has not been applied\. The proposal was withdrawn/);
    assert.doesNotMatch(texts.at(-2), INSTRUCTIONS);
    assert.equal(texts.at(-1), reply(turn));
    assert.equal(after.cartProposal.proposalId, proposalOf(turn).proposalId);
    assert.equal((await stored(it.proposal)).state, "SUPERSEDED");
    // The stored markers never reach the model provider.
    assert.doesNotMatch(JSON.stringify(fx.model.requests.at(-1)!.contents), /"proposal"/);
  });

  test("history and proposals stay with their user and conversation", async () => {
    const it = await awaiting();
    const stranger = await twoLines();
    assert.equal((await rest(stranger, "GET", `/chat/conversations/${it.user.conversationId}`)).status, 404);
    const other = await it.user.conversation();
    const elsewhere = (await rest(it.user, "GET", `/chat/conversations/${other}`)).body;
    assert.deepEqual([elsewhere.messages, elsewhere.cartProposal], [[], null]);
    await view(stranger);
    assert.equal((await view(it.user)).cartProposal.proposalId, it.proposal.proposalId);
  });
});
