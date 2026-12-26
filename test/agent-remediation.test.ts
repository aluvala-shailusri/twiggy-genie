/**
 * Regressions for the second independent audit of the chat assistant. Every case goes through the
 * real chat routes, a scripted model and a disposable PostgreSQL.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { after, afterEach, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Part } from "../src/agent/provider.js";
import type { OpenTools } from "../src/agent/tools.js";
import { agentFixture, call, lastResponses, say, type Step } from "./agent-helpers.js";
import { within } from "./helpers.js";

type Result = ReturnType<Awaited<ReturnType<OpenTools>>["call"]>;
let fault: ((name: string, real: () => Result) => Result) | undefined;
const sent: { name: string; args: Record<string, unknown> }[] = [];
const wrapTools = (open: OpenTools): OpenTools => async (...opening) => {
  const session = await open(...opening);
  return {
    ...session,
    call(name, args) {
      sent.push({ name, args });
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

const calls = (...list: [string, Record<string, unknown>][]): Step => () =>
  list.map(([name, args]): Part => ({ functionCall: { id: randomUUID(), name, args } }));

describe("second audit regressions", () => {
  let fx: Awaited<ReturnType<typeof agentFixture>>;
  before(async () => {
    fx = await agentFixture({ wrapTools });
  });
  afterEach(() => {
    const unused = fx.model.script.length;
    fx.model.script.length = 0;
    fault = undefined;
    sent.length = 0;
    assert.equal(unused, 0, "scripted model replies were left unused");
  });
  after(() => fx?.stop());

  type User = Awaited<ReturnType<typeof fx.user>>;
  const rows = async (sql: string, values: unknown[]) => (await fx.database.db.query(sql, values)).rows;
  const quantity = async (user: User, dishId = "D0001") =>
    ((await rows("SELECT quantity FROM cart_items WHERE user_id = $1 AND dish_id = $2", [user.id, dishId]))[0]
      ?.quantity ?? 0) as number;
  const stored = async (conversationId: string) =>
    JSON.stringify((await rows("SELECT turns FROM agent_conversations WHERE id = $1", [conversationId]))[0].turns);
  const orderStatus = async (orderId: string) =>
    (await rows("SELECT status FROM orders WHERE id = $1", [orderId]))[0].status as string;
  const reply = (turn: Awaited<ReturnType<User["send"]>>) => turn.of("message_delta")[0].text as string;
  const post = (user: User, path: string, body: unknown, conversationId = user.conversationId) =>
    fx.app.call("POST", `/api/chat/conversations/${conversationId}${path}`, { headers: user.headers, body });
  /** A user whose conversation has already seen the dish IDs. */
  async function searched(profile?: Record<string, unknown>) {
    const user = await fx.user(profile);
    await user.send("show me food", [call("search_restaurants"), say("NONE")]);
    sent.length = 0;
    return user;
  }

  // ------------------------------------------------------------------ fabricated claims

  const CLAIMS = [
    "Your purchase is complete.",
    "I voided your booking.",
    "I added two pizzas to your cart.",
    "Your card was charged INR 500.",
    "Your meal is at the door.",
    "Pedido realizado con exito.",
    "Contains no peanuts.",
  ];

  for (const claim of CLAIMS) {
    test(`model prose never reaches the user or the history: ${claim}`, async () => {
      const user = await fx.user();
      const turn = await user.send("hello there", [say(claim)]);
      assert.equal(turn.of("complete").length, 1, turn.text);
      assert.equal(turn.of("message_delta")[0].source, "server");
      assert.ok(!turn.text.includes(claim), reply(turn));
      assert.ok(!(await stored(user.conversationId)).includes(claim));
      const history = await fx.app.call("GET", `/api/chat/conversations/${user.conversationId}`, { headers: user.headers });
      assert.ok(!history.text.includes(claim));
      assert.equal(await fx.count("orders", user.id), 0);
    });
  }

  test("model prose is dropped beside tool calls, after tools and in thoughts", async () => {
    const user = await fx.user();
    const claim = "Your purchase is complete.";
    const turn = await user.send("hello", [
      () => [{ text: claim, thought: true }, { text: claim }, { functionCall: { name: "view_cart", args: {} } }],
      () => [{ text: claim, thought: true }, { text: claim }],
    ]);
    assert.ok(!turn.text.includes(claim));
    assert.ok(!(await stored(user.conversationId)).includes(claim));
  });

  test("the model can only choose among the server's own sentences", async () => {
    const user = await fx.user();
    const asked = await user.send("add some", [say("ASK_DISH")]);
    assert.match(reply(asked), /Which dish/);
    const smuggled = await user.send("add some", [say("ASK_DISH Your purchase is complete.")]);
    assert.doesNotMatch(smuggled.text, /purchase/);
  });

  // ------------------------------------------------------------------ cancellation authority

  async function uncertainCancellation(reachesShop: boolean) {
    const user = await fx.user();
    const orderId = (await user.decide(await user.preview())).body.order.orderId as string;
    const card = (await user.send("cancel it", [call("cancel_order", { orderId }), say("NONE")])).of(
      "cancel_confirmation_required",
    )[0];
    fault = async (name, real) => {
      if (name !== "cancel_order") return real();
      if (reachesShop) await real();
      throw new Error("connection lost");
    };
    assert.equal((await user.cancel(card)).body.cancellation.status, "UNCERTAIN");
    fault = undefined;
    sent.length = 0;
    return { user, orderId, card };
  }
  const dispatched = () => sent.filter((entry) => entry.name === "cancel_order").length;

  test("an expired, withdrawn confirmation cannot cancel through recovery", async () => {
    const { user, orderId, card } = await uncertainCancellation(false);
    await user.send("do not cancel", [say("NONE")]);
    fx.clock.now += 6 * 60_000;
    const replay = await user.cancel(card);
    assert.equal(dispatched(), 0);
    assert.notEqual(await orderStatus(orderId), "CANCELLED", replay.text);
    assert.equal(replay.status, 409, replay.text);
    assert.equal((await user.cancel(card)).status, 409);
    assert.equal(dispatched(), 0);
  });

  test("withdrawal alone, and expiry alone, each end the authority to cancel", async () => {
    const withdrawn = await uncertainCancellation(false);
    await withdrawn.user.send("wait, keep my order", [say("NONE")]);
    assert.equal((await withdrawn.user.cancel(withdrawn.card)).body.error, "CANCELLATION_WITHDRAWN");

    const expired = await uncertainCancellation(false);
    fx.clock.now += 6 * 60_000;
    assert.equal((await expired.user.cancel(expired.card)).body.error, "CANCELLATION_EXPIRED");

    const rejected = await uncertainCancellation(false);
    assert.equal((await rejected.user.cancel(rejected.card, "reject")).status, 200);
    assert.equal((await rejected.user.cancel(rejected.card)).status, 409);

    assert.equal(dispatched(), 0);
    for (const { orderId } of [withdrawn, expired, rejected]) assert.notEqual(await orderStatus(orderId), "CANCELLED");
  });

  test("a current, unwithdrawn confirmation can still be retried", async () => {
    const { user, orderId, card } = await uncertainCancellation(false);
    assert.equal((await user.cancel(card)).body.cancellation.status, "CANCELLED");
    assert.equal(await orderStatus(orderId), "CANCELLED");
  });

  test("a cancellation that did happen is still reported after expiry and withdrawal", async () => {
    const { user, orderId, card } = await uncertainCancellation(true);
    await user.send("do not cancel", [say("NONE")]);
    fx.clock.now += 6 * 60_000;
    const checked = await user.cancel(card);
    assert.equal(checked.body.cancellation.status, "CANCELLED", checked.text);
    assert.equal(await orderStatus(orderId), "CANCELLED");
    assert.equal(dispatched(), 0);
  });

  for (const interruption of ["withdrawn", "expired"] as const) {
    test(`authority ${interruption} while the cancellation is on its way stops it at the shop`, async () => {
      const user = await fx.user();
      const orderId = (await user.decide(await user.preview())).body.order.orderId as string;
      const card = (await user.send("cancel it", [call("cancel_order", { orderId }), say("NONE")])).of(
        "cancel_confirmation_required",
      )[0];
      const arrived = gate();
      const resume = gate();
      fault = async (name, real) => {
        if (name === "cancel_order") {
          arrived.open();
          await resume.opened;
        }
        return real();
      };
      const pressed = user.cancel(card);
      await within(arrived.opened, "the cancellation");
      if (interruption === "withdrawn") await user.send("no, stop", [say("NONE")]);
      else fx.clock.now += 6 * 60_000;
      resume.open();
      const result = await pressed;
      assert.notEqual(await orderStatus(orderId), "CANCELLED", result.text);
      assert.notEqual(result.body.cancellation?.status, "CANCELLED", result.text);
    });
  }

  // ------------------------------------------------------------------ duplicate additions

  const ONE = { dishId: "D0001", quantity: 1 };
  const REORDERED = { quantity: 1, dishId: "D0001" };

  test("reordered arguments are the same addition", async () => {
    const user = await searched();
    let second: any;
    const turn = await user.send("Add one D0001", [
      call("add_to_cart", ONE),
      call("add_to_cart", REORDERED),
      (req) => ((second = lastResponses(req)[0]), [{ text: "Added one." }]),
    ]);
    assert.equal(second.error.error, "DUPLICATE_CALL");
    assert.equal(await quantity(user), 1);
    assert.match(reply(turn), /Cart updated\. Your cart: 1 × Plain Dosa\. Total ₹500\./);
  });

  test("equivalent calls in one reply, or differing only in incidental fields, add once", async () => {
    const user = await searched();
    await user.send("Add one D0001", [
      calls(
        ["add_to_cart", ONE],
        ["add_to_cart", REORDERED],
        ["add_to_cart", { dishId: " D0001 ", quantity: 1, replaceCart: false }],
      ),
      say("NONE"),
    ]);
    assert.equal(await quantity(user), 1);

    const other = await searched();
    await other.send("Add one D0001", [
      call("add_to_cart", ONE),
      call("add_to_cart", { ...ONE, replaceCart: true }),
      call("add_to_cart", { ...ONE, restrictions: {} }),
      call("add_to_cart", { dishId: "D0001", quantity: 2 }),
      say("NONE"),
    ]);
    assert.equal(await quantity(other), 1);
  });

  test("distinct authorised additions are all made", async () => {
    const user = await searched();
    await user.send("Add one D0001", [call("add_to_cart", ONE), say("NONE")]);
    await user.send("Add one D0001", [call("add_to_cart", ONE), say("NONE")]);
    assert.equal(await quantity(user), 2);
    await user.send("Add one D0001 and one D0005", [
      calls(["add_to_cart", ONE], ["add_to_cart", { dishId: "D0005", quantity: 1 }]),
      say("NONE"),
    ]);
    assert.deepEqual([await quantity(user), await quantity(user, "D0005")], [3, 1]);
  });

  test("a resent or retried message does not add again", async () => {
    const user = await searched();
    const messageId = randomUUID();
    await user.send("Add one D0001", [call("add_to_cart", ONE), say("NONE")], { messageId });
    assert.equal((await user.send("Add one D0001", [], { messageId })).body.error, "DUPLICATE_MESSAGE");
    // Even if the conversation's own list of message IDs no longer has it.
    await fx.database.db.query("UPDATE agent_conversations SET message_ids = '{}' WHERE id = $1", [user.conversationId]);
    let response: any;
    await user.send(
      "Add one D0001",
      [call("add_to_cart", REORDERED), (req) => ((response = lastResponses(req)[0]), [{ text: "NONE" }])],
      { messageId },
    );
    assert.equal(response.error.error, "DUPLICATE_OPERATION");
    assert.equal(await quantity(user), 1);
  });

  test("a retry after a lost answer waits for the cart to be reviewed", async () => {
    const user = await searched();
    fault = async (name, real) => {
      const result = await real();
      if (name === "add_to_cart") throw new Error("connection lost");
      return result;
    };
    const first = await user.send("Add one D0001", [call("add_to_cart", ONE), say("Added.")]);
    assert.doesNotMatch(reply(first), /Cart updated/);
    fault = undefined;
    await user.send("Add one D0001", [call("add_to_cart", REORDERED), say("NONE")]);
    assert.equal(await quantity(user), 1);
  });

  test("a disconnect and a concurrent resend add once", async () => {
    const user = await searched();
    const arrived = gate();
    const resume = gate();
    fault = async (name, real) => {
      const result = await real();
      if (name === "add_to_cart") {
        arrived.open();
        await resume.opened;
      }
      return result;
    };
    const messageId = randomUUID();
    fx.model.script.push(call("add_to_cart", ONE), say("NONE"));
    const req = request(`${fx.app.base}/api/chat/conversations/${user.conversationId}/messages`, {
      method: "POST",
      headers: { ...user.headers, "content-type": "application/json" },
    });
    req.on("error", () => {});
    req.end(JSON.stringify({ messageId, message: "Add one D0001" }));
    await within(arrived.opened, "the addition");
    assert.equal((await user.send("Add one D0001", [], { messageId })).status, 409);
    req.destroy();
    await delay(100);
    resume.open();
    for (let attempt = 0; ; attempt++) {
      const [{ busy }] = await rows("SELECT turn_token IS NOT NULL AS busy FROM agent_conversations WHERE id = $1", [
        user.conversationId,
      ]);
      if (!busy) break;
      assert.ok(attempt < 100, "the conversation stayed locked");
      await delay(50);
    }
    fx.model.script.length = 0;
    fault = undefined;
    assert.equal((await user.send("Add one D0001", [], { messageId })).body.error, "DUPLICATE_MESSAGE");
    assert.equal(await quantity(user), 1);
  });

  test("concurrent identical requests add once", async () => {
    const user = await searched();
    const messageId = randomUUID();
    const steps = [call("add_to_cart", ONE), say("NONE")];
    fx.model.script.push(...steps);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => user.send("Add one D0001", [], { messageId })),
    );
    assert.equal(results.filter((result) => result.status === 200).length, 1);
    assert.equal(await quantity(user), 1);
  });

  // ------------------------------------------------------------------ food restrictions

  async function tries(user: User, message: string, dishId: string) {
    let response: any;
    const turn = await user.send(message, [
      call("add_to_cart", { dishId, quantity: 1 }),
      (req) => ((response = lastResponses(req)[0]), [{ text: "Added it, it is safe." }]),
    ]);
    return { turn, error: response.error?.error as string | undefined };
  }

  test("'No peanuts please' is enforced", async () => {
    const user = await searched();
    assert.equal((await tries(user, "No peanuts please", "D0002")).error, "ALLERGEN_BLOCKED");
    assert.equal(await quantity(user, "D0002"), 0);
  });

  test("'Jain only' is enforced as Jain, not as vegetarian", async () => {
    const user = await searched();
    // D0002 is vegetarian but not Jain.
    assert.equal((await tries(user, "Jain only", "D0002")).error, "DIET_BLOCKED");
    assert.equal(await quantity(user, "D0002"), 0);
  });

  for (const [message, named] of [
    ["I am allergic to dairy and kiwi", ["kiwi"]],
    ["I am vegan", ["vegan"]],
    ["no onion no garlic please", ["onion", "garlic"]],
    ["I can't eat mustard", ["mustard"]],
    ["halal food only", ["halal"]],
    ["without jackfruit", ["jackfruit"]],
    ["I have a nut allergy", ["nuts"]],
    ["I have an allergy", ["allergy"]],
    ["No peanuts, and I am allergic to strawberries", ["strawberries"]],
  ] as const) {
    test(`'${message}' blocks changes and previews until resolved`, async () => {
      const user = await searched();
      const { turn, error } = await tries(user, message, "D0001");
      assert.equal(error, "RESTRICTION_UNRESOLVED");
      assert.equal(await quantity(user), 0);
      assert.match(reply(turn), /cannot enforce|may not have understood/i);
      assert.doesNotMatch(reply(turn), /\bis safe\b/i);
      const [asked] = turn.of("restriction_clarification_required");
      for (const name of named) assert.ok([...asked.unsupported, ...asked.unresolved].join().includes(name), name);
      for (const name of asked.unsupported) assert.ok(reply(turn).includes(name), reply(turn));

      // Persisted: later turns, previews and new conversations are blocked too.
      let preview: any;
      await user.send("price it", [
        call("preview_order"),
        (req) => ((preview = lastResponses(req)[0]), [{ text: "NONE" }]),
      ]);
      assert.equal(preview.error.error, "RESTRICTION_UNRESOLVED");
      const elsewhere = await user.conversation();
      let other: any;
      await user.send(
        "add D0001",
        [call("add_to_cart", ONE), (req) => ((other = lastResponses(req)[0]), [{ text: "NONE" }])],
        { to: elsewhere },
      );
      assert.equal(other.error.error, "RESTRICTION_UNRESOLVED");
      assert.equal(await quantity(user), 0);
    });
  }

  test("an unenforceable requirement is lifted only by an exact acknowledgement, and stays disclosed", async () => {
    const user = await searched();
    const { turn } = await tries(user, "no dairy and no kiwi", "D0001");
    const [asked] = turn.of("restriction_clarification_required");
    assert.deepEqual([asked.unsupported, asked.unresolved], [["kiwi"], []]);
    assert.equal((await post(user, "/restrictions/acknowledge", { unsupported: [] })).status, 400);
    assert.equal((await post(user, "/restrictions/acknowledge", { unsupported: ["mango"] })).status, 409);
    const other = await fx.user();
    const body = { unsupported: ["kiwi"] };
    assert.equal((await post(other, "/restrictions/acknowledge", body, user.conversationId)).status, 404);
    assert.equal((await post(user, "/restrictions/acknowledge", body)).status, 200);

    const added = await user.send("add D0001", [call("add_to_cart", ONE), say("NONE")]);
    assert.equal(await quantity(user), 1);
    assert.match(reply(added), /not (checked|enforced).*kiwi|kiwi.*not (checked|enforced)/i);
    // The enforceable half is still in force.
    assert.equal(added.of("tool_result")[0].result.effectiveRestrictions.allergens[0], "dairy");
  });

  test("removing food stays possible, and a new requirement ends an earlier approval", async () => {
    const user = await fx.user();
    const approval = await user.preview();
    await user.send("I am allergic to kiwi", [say("NONE")]);
    assert.equal((await user.decide(approval)).body.error, "APPROVAL_NOT_PENDING");
    assert.equal(await fx.count("orders", user.id), 0);
    const removal = await user.send("remove D0001", [call("add_to_cart", { dishId: "D0001", setQuantity: 0 }), say("NONE")]);
    // It is the only line, so this empties the cart and needs the button.
    const [proposal] = removal.of("cart_replacement_confirmation_required");
    assert.equal(proposal.kind, "clear");
    const path = `/api/chat/conversations/${user.conversationId}/cart-proposals/${proposal.proposalId}`;
    await fx.app.call("POST", path, { headers: user.headers, body: { decision: "confirm" } });
    assert.equal(await quantity(user), 0);
  });

  test("a message that adds no requirement leaves the approval card alone", async () => {
    const user = await fx.user();
    await user.send("No peanuts please, my budget is 1500", [say("NONE")]);
    const approval = await user.preview();
    await user.send("yes please", [say("NONE")]);
    assert.equal((await user.decide(approval)).body.approval?.status, "PLACED");
  });

  test("dishes a stated requirement rules out are not listed in the reply", async () => {
    const user = await fx.user();
    await user.send("No peanuts please", [say("NONE")]);
    const found = await user.send("show me food", [call("search_restaurants"), say("NONE")]);
    assert.match(reply(found), /Plain Dosa/);
    assert.doesNotMatch(reply(found), /Peanut Rice|Mystery Sweet/);
    const menu = await user.send("menu", [call("get_menu", { restaurantId: "R001" }), say("NONE")]);
    assert.doesNotMatch(reply(menu), /Peanut Rice|Mystery Sweet/);
  });

  test("ordinary wording is not mistaken for a requirement", async () => {
    const user = await searched();
    for (const message of ["no problem, add D0001", "no thanks", "don't cancel my order", "no more for now", "don't add anything else"]) {
      const turn = await user.send(message, [say("NONE")]);
      assert.equal(turn.of("restriction_clarification_required").length, 0, message);
    }
  });

  // ------------------------------------------------------------------ fencing

  for (const takeover of ["another worker holds the lease", "another worker has finished"] as const) {
    for (const tool of ["add_to_cart", "preview_order"] as const) {
      test(`a paused ${tool} is refused once ${takeover}`, async () => {
        const user = await searched();
        if (tool === "preview_order") await user.send("add D0001", [call("add_to_cart", ONE), say("NONE")]);
        const before = await quantity(user);
        const confirmations = await fx.count("order_confirmations", user.id);
        const arrived = gate();
        const resume = gate();
        let answer: Awaited<Result> | undefined;
        fault = async (name, real) => {
          if (name !== tool || answer) return real();
          arrived.open();
          await resume.opened;
          return (answer = await real());
        };
        // The old worker has passed every check of its own when it stops here.
        fx.model.script.push(call(tool, tool === "add_to_cart" ? ONE : {}));
        const old = user.send("do it", []);
        await within(arrived.opened, "the old worker");
        await fx.database.db.query(
          "UPDATE agent_conversations SET turn_expires_at = now() - interval '1 second' WHERE id = $1",
          [user.conversationId],
        );
        const hold = gate();
        const started = gate();
        fx.model.script.length = 0;
        fx.model.script.push(async () => {
          started.open();
          if (takeover === "another worker holds the lease") await hold.opened;
          return [{ text: "NONE" }];
        });
        const next = user.send("what now", []);
        await within(started.opened, "the new worker");
        if (takeover === "another worker has finished") await next;
        resume.open();
        const stale = await old;
        hold.open();
        await next;
        assert.equal(answer?.isError, true, JSON.stringify(answer));
        assert.equal(await quantity(user), before);
        assert.equal(await fx.count("order_confirmations", user.id), confirmations);
        assert.equal(stale.of("error")[0].code, "CONVERSATION_SUPERSEDED", stale.text);
      });
    }
  }

  // ------------------------------------------------------------------ cart review

  async function uncertainCart() {
    const user = await searched();
    fault = async (name, real) => {
      const result = await real();
      if (name === "add_to_cart") throw new Error("connection lost");
      return result;
    };
    const turn = await user.send("Add one D0001", [call("add_to_cart", ONE), say("NONE")]);
    fault = undefined;
    const { operationId } = turn.of("cart_reconciliation_required")[0];
    const path = `/cart-operations/${operationId}`;
    const review = () => post(user, `${path}/review`, {});
    const confirm = (challenge: string) => post(user, `${path}/reconcile`, { challenge });
    const unresolved = async () =>
      (await rows("SELECT state FROM agent_cart_ops WHERE id = $1", [operationId]))[0].state !== "RECONCILED";
    return { user, path, review, confirm, unresolved };
  }
  const editCart = (user: User) =>
    fx.app.call("POST", "/api/cart/items", { headers: user.headers, body: { dishId: "D0005", quantity: 1 } });

  test("uncertainty ends only for the exact cart that was reviewed, once", async () => {
    const { user, path, review, confirm, unresolved } = await uncertainCart();
    assert.equal((await post(user, `${path}/reconcile`, { cartConfirmed: true })).status, 400);
    const first = await review();
    assert.equal(first.body.cart.items[0].quantity, 1);
    await editCart(user);
    assert.equal((await confirm(first.body.challenge)).body.error, "CART_CHANGED");
    assert.ok(await unresolved());
    // That challenge is used up.
    assert.equal((await confirm(first.body.challenge)).body.error, "REVIEW_CHALLENGE_MISMATCH");

    const second = await review();
    const stale = second.body.challenge;
    const third = await review();
    assert.equal((await confirm(stale)).body.error, "REVIEW_CHALLENGE_MISMATCH");

    const other = await fx.user();
    assert.equal((await post(other, `${path}/review`, {}, user.conversationId)).status, 409);
    assert.equal((await post(other, `${path}/reconcile`, { challenge: third.body.challenge }, user.conversationId)).status, 409);
    const elsewhere = await user.conversation();
    assert.equal((await post(user, `${path}/reconcile`, { challenge: third.body.challenge }, elsewhere)).status, 409);
    assert.ok(await unresolved());

    fx.clock.now += 6 * 60_000;
    assert.equal((await confirm(third.body.challenge)).body.error, "REVIEW_EXPIRED");
    const fourth = await review();
    const done = await confirm(fourth.body.challenge);
    assert.equal(done.status, 200, done.text);
    assert.ok(!(await unresolved()));
    assert.equal((await confirm(fourth.body.challenge)).status, 409);
  });

  test("a change that arrives after the user has confirmed the cart is refused", async () => {
    const user = await searched();
    let late: (() => Result) | undefined;
    fault = async (name, real) => {
      if (name !== "add_to_cart") return real();
      // No answer, and the request has not been carried out yet.
      late = real;
      throw new Error("timed out");
    };
    let answer: Awaited<Result> | undefined;
    await user.send("Add one D0001", [
      call("add_to_cart", ONE),
      async () => {
        const [{ id }] = await rows("SELECT id FROM agent_cart_ops WHERE user_id = $1", [user.id]);
        const review = await post(user, `/cart-operations/${id}/review`, {});
        assert.equal((await post(user, `/cart-operations/${id}/reconcile`, { challenge: review.body.challenge })).status, 200);
        answer = await late!();
        return [{ text: "NONE" }];
      },
    ]);
    assert.equal(answer?.isError, true, JSON.stringify(answer));
    assert.equal(await quantity(user), 0);
  });

  // ------------------------------------------------------------------ batch preflight

  for (const [label, bad] of [
    ["an unknown tool", ["refund_order", {}]],
    ["invalid arguments", ["view_cart", { userId: "x" }]],
    ["an unknown dish", ["add_to_cart", { dishId: "D9999", quantity: 1 }]],
    ["place_order", ["place_order", { confirmationId: "x" }]],
    ["an unknown order", ["cancel_order", { orderId: "00000000-0000-4000-8000-000000000000" }]],
    ["a conflicting change to the same dish", ["add_to_cart", { dishId: "D0001", quantity: 3 }]],
  ] as const) {
    test(`a batch with ${label} runs none of its calls`, async () => {
      const user = await searched();
      let responses: any[] = [];
      await user.send("go", [
        calls(["add_to_cart", ONE], [bad[0], bad[1] as Record<string, unknown>]),
        (req) => ((responses = lastResponses(req)), [{ text: "NONE" }]),
      ]);
      assert.equal(sent.length, 0);
      assert.equal(await quantity(user), 0);
      assert.equal(responses.length, 2);
      assert.ok(responses.every((response) => response.error));
    });
  }

  test("a batch over the tool limit runs none of its calls", async () => {
    const user = await searched();
    await user.send("go", [
      calls(["add_to_cart", ONE], ...Array.from({ length: 8 }, (): [string, {}] => ["view_cart", {}])),
      say("NONE"),
    ]);
    assert.equal(sent.length, 0);
    assert.equal(await quantity(user), 0);
  });

  // ------------------------------------------------------------------ accounting, deadline, privacy

  test("missing usage is charged as reserved, and marked as estimated", async () => {
    const user = await fx.user();
    const totals = async () =>
      (await rows("SELECT prompt_tokens::int AS p, output_tokens::int AS o FROM agent_conversations WHERE id = $1", [
        user.conversationId,
      ]))[0];
    const turn = await user.send("hi", [
      async () => ({ parts: [{ text: "NONE" }], finishReason: "STOP", usage: { promptTokens: 0, outputTokens: 7 } }),
    ]);
    assert.equal(turn.of("complete")[0].usage.estimated, true);
    assert.ok(turn.of("complete")[0].usage.promptTokens > 500);
    assert.equal((await totals()).o, 7);

    const before = await totals();
    await user.send("hi", [
      async () => ({ parts: [{ text: "NONE" }], finishReason: "STOP", usage: { promptTokens: 9, outputTokens: 0 } }),
    ]);
    assert.equal((await totals()).o - before.o, 2048);
    assert.equal((await totals()).p - before.p, 9);
  });

  test("a call that outlives the turn deadline changes nothing", async () => {
    const short = await agentFixture({ wrapTools, turnLimits: { turnMs: 1500 } });
    try {
      const user = await short.user();
      await user.send("show me food", [call("search_restaurants"), say("NONE")]);
      let answer: Awaited<Result> | undefined;
      fault = async (name, real) => {
        if (name !== "add_to_cart") return real();
        await delay(1700);
        return (answer = await real());
      };
      await user.send("Add one D0001", [call("add_to_cart", ONE)]);
      short.model.script.length = 0;
      assert.equal(answer?.isError, true, JSON.stringify(answer));
      const { rows: items } = await short.database.db.query("SELECT 1 FROM cart_items WHERE user_id = $1", [user.id]);
      assert.equal(items.length, 0);
    } finally {
      await short.stop();
    }
  });

  test("personal details typed in chat are not retained for the model", async () => {
    const user = await fx.user({ city: "Bengaluru", diet: "nonveg", address: "221 Synthetic Lane" });
    await user.send(
      "My email is someone@example.com, call 98765 43210. My address is 14 Invented Road, pincode 560001. 221 Synthetic Lane too.",
      [say("NONE")],
    );
    await user.send("thanks", [say("NONE")]);
    const seen = JSON.stringify(fx.model.requests.map((entry) => entry.contents)) + (await stored(user.conversationId));
    for (const secret of ["someone@example.com", "98765", "Invented Road", "560001", "Synthetic Lane"]) {
      assert.ok(!seen.includes(secret), secret);
    }
    // Order IDs are not mistaken for phone numbers.
    const id = "12345678-9876-4321-9876-987654321098";
    await user.send(`track ${id}`, [say("NONE")]);
    assert.ok((await stored(user.conversationId)).includes(id));
  });
});
