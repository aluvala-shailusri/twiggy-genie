import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { after, afterEach, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ProviderError, type ModelProvider, type ProviderCode } from "../src/agent/provider.js";
import { bounded } from "../src/agent/store.js";
import type { OpenTools } from "../src/agent/tools.js";
import { INJECTION } from "./fixtures.js";
import { agentFixture, call, lastResponses, parseEvents, say, type Step } from "./agent-helpers.js";
import { serve, within } from "./helpers.js";

/** Set by a test to interfere with the answers of MCP calls. */
let fault: ((name: string, result: () => ReturnType<Awaited<ReturnType<OpenTools>>["call"]>) => any) | undefined;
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

describe("chat assistant against PostgreSQL", () => {
  let fx: Awaited<ReturnType<typeof agentFixture>>;
  before(async () => {
    fx = await agentFixture({ wrapTools });
  });
  afterEach(() => {
    assert.equal(fx.model.script.length, 0, "scripted model replies were left unused");
    fx.model.script.length = 0;
    fault = undefined;
    sent.length = 0;
  });
  after(() => fx?.stop());

  const orderStatus = async (orderId: string) =>
    (await fx.database.db.query("SELECT status FROM orders WHERE id = $1", [orderId])).rows[0].status as string;

  const lost = (target: string, times = 1) => {
    fault = async (name, real) => {
      const result = await real();
      if (name === target && times-- > 0) throw new Error("connection lost");
      return result;
    };
  };

  test("search, menu, cart updates and follow-ups share one server-owned conversation", async () => {
    const user = await fx.user();
    const first = await user.send("Find vegetarian dosa under ₹600", [
      call("search_restaurants", { q: "dosa", diet: "veg", maxDishPrice: 600, limit: 50 }),
      say("Plain Dosa is ₹500."),
    ]);
    assert.equal(first.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.deepEqual(first.events.map((event) => event.event), ["tool_start", "tool_result", "suggestions", "message_delta", "complete"]);
    assert.equal(sent[0]!.args.limit, 8);
    assert.equal(first.of("tool_result")[0].result.restaurants[0].dishes[0].id, "D0001");
    assert.deepEqual(first.of("complete")[0].usage, { promptTokens: 20, outputTokens: 10 });

    await user.send("Show the menu and add two of the first dish", [
      call("get_menu", { restaurantId: "R001" }),
      call("add_to_cart", { dishId: "D0001", quantity: 2 }),
      say("Added."),
    ]);
    // The earlier turn, with its tool results, is what the model sees again.
    assert.ok(JSON.stringify(fx.model.requests.at(-3)!.contents).includes("Find vegetarian dosa"));

    const viewed = await user.send("What's in my cart?", [call("view_cart"), say("Two dosas.")]);
    assert.equal(viewed.of("tool_result")[0].result.total, 1000);
    const removed = await user.send("Remove one", [call("add_to_cart", { dishId: "D0001", setQuantity: 1 }), say("Done.")]);
    // A reduction is only proposed; the user's button does it.
    const [fewer] = removed.of("cart_replacement_confirmation_required");
    const confirmed = await fx.app.call("POST", `/api/chat/conversations/${user.conversationId}/cart-proposals/${fewer.proposalId}`, {
      headers: user.headers,
      body: { decision: "confirm" },
    });
    assert.equal(confirmed.body.cart.total, 500);

    const history = await fx.app.call("GET", `/api/chat/conversations/${user.conversationId}`, { headers: user.headers });
    const [asked, answered] = history.body.messages;
    assert.deepEqual(asked, { role: "user", text: "Find vegetarian dosa under ₹600" });
    assert.match(answered.text, /^Here are the best matches:\n1\. Plain Dosa, Kitchen R001, ₹500, ★\d(\.\d)?\s+No order was placed or cancelled by this message\. Food settings in force: none\./);
    // The listed dishes come back with the reply, so the cards survive a reload. Their IDs are data, not the reply's text.
    assert.deepEqual(answered.suggestions.map((item: any) => [item.dishId, item.name, item.price, item.restaurantName]), [["D0001", "Plain Dosa", 500, "Kitchen R001"]]);
    assert.ok(!answered.text.includes("D0001"));
    const { rows } = await fx.database.db.query(
      "SELECT prompt_tokens::int AS p FROM agent_conversations WHERE id = $1",
      [user.conversationId],
    );
    assert.equal(rows[0].p, 90);
  });

  test("a clarifying question uses no tool", async () => {
    const user = await fx.user();
    const turn = await user.send("Add some", [say("Which dish, and how many?")]);
    assert.deepEqual(turn.events.map((event) => event.event), ["message_delta", "complete"]);
  });

  test("the model is offered seven shop tools and the pause function, never place_order or a user ID", async () => {
    const user = await fx.user();
    await user.send("hello");
    const { tools } = fx.model.requests.at(-1)!;
    assert.deepEqual(tools.map((tool) => tool.name), [
      "search_restaurants", "get_menu", "view_cart", "add_to_cart", "preview_order", "track_order", "cancel_order",
      "flag_food_requirement",
    ]);
    assert.doesNotMatch(JSON.stringify(tools.map((tool) => tool.parametersJsonSchema)), /userId|\$schema|"if"/);
  });

  test("unknown functions and invalid or foreign arguments never reach MCP", async () => {
    const user = await fx.user();
    let errors: any[] = [];
    await user.send("go", [
      call("refund_order"),
      call("view_cart", { userId: randomUUID() }),
      call("add_to_cart", { dishId: "D0001", quantity: "2" }),
      call("add_to_cart", { dishId: "D0009", quantity: 1 }),
      (request) => {
        errors = request.contents.flatMap((c) => c.parts ?? []).flatMap((p) => p.functionResponse?.response ?? []);
        return [{ text: "no" }];
      },
    ]);
    assert.deepEqual(errors.map((response: any) => response.error.error), [
      "UNKNOWN_TOOL", "INVALID_ARGUMENTS", "INVALID_ARGUMENTS", "UNKNOWN_DISH",
    ]);
    assert.equal(sent.length, 0);
  });

  test("an order is placed only by the approval request", async () => {
    const user = await fx.user();
    const approval = await user.preview("D0001", 2);
    assert.deepEqual(
      [approval.status, approval.step, approval.requiresSecondApproval, approval.preview.total],
      ["PENDING", 1, false, 1000],
    );
    assert.equal(await fx.count("orders", user.id), 0);

    // Neither chat words nor the model asking for place_order places anything.
    const { rows } = await fx.database.db.query("SELECT id FROM order_confirmations WHERE user_id = $1", [user.id]);
    const confirmationId = rows[0].id as string;
    let refusal: any;
    const insisted = await user.send("yes, confirm, place it now", [
      call("place_order", { confirmationId }),
      (request) => {
        refusal = lastResponses(request)[0];
        return [{ text: "Please use the button." }];
      },
    ]);
    assert.equal(refusal.error.error, "APPROVAL_REQUIRED");
    assert.equal(insisted.of("approval_required")[0].approvalId, approval.approvalId);
    assert.equal(await fx.count("orders", user.id), 0);
    assert.ok(!sent.some((entry) => entry.name === "place_order"));
    // The confirmation ID is in nothing the model or client received.
    assert.ok(!insisted.text.includes(confirmationId));
    assert.ok(!JSON.stringify(fx.model.requests.map((r) => r.contents.slice(0, -2))).includes(confirmationId));

    const placed = await user.decide(approval);
    assert.equal(placed.status, 200, placed.text);
    assert.deepEqual([placed.body.approval.status, placed.body.order.status, placed.body.order.total], ["PLACED", "PLACED", 1000]);
    assert.ok(!placed.text.includes(confirmationId));
    assert.equal(await fx.count("orders", user.id), 1);

    const again = await user.decide(approval);
    assert.equal(again.body.approval.orderId, placed.body.order.orderId);
    assert.equal(await fx.count("orders", user.id), 1);

    const orderId = placed.body.order.orderId;
    const tracked = await user.send("Track my order", [call("track_order", { orderId }), say("Placed.")]);
    assert.equal(tracked.of("tool_result")[0].result.status, "PLACED");
    const asked = await user.send("Cancel my order", [call("cancel_order", { orderId }), say("Cancelled.")]);
    assert.equal(await orderStatus(orderId), "PLACED");
    const [card] = asked.of("cancel_confirmation_required");
    assert.equal((await user.cancel(card)).body.cancellation.status, "CANCELLED");
    assert.equal(await orderStatus(orderId), "CANCELLED");
  });

  test("a chat message never cancels, whatever it says or the menu says", async () => {
    const user = await fx.user();
    const orderId = (await user.decide(await user.preview())).body.order.orderId;
    for (const message of [
      "Don't cancel my order",
      "Can I cancel my order?",
      "What happens if I cancel?",
      "cancel the other one",
      "Show me the menu",
    ]) {
      // A model that reads every one of these as a request, and then claims it was done.
      const turn = await user.send(message, [call("cancel_order", { orderId }), say("Your order is cancelled.")]);
      assert.equal(await orderStatus(orderId), "PLACED", message);
      assert.match(turn.of("message_delta")[0].text, /Nothing has been cancelled/, message);
    }
    assert.ok(!sent.some((entry) => entry.name === "cancel_order"));
  });

  test("a cancellation needs its own current confirmation, once", async () => {
    const user = await fx.user();
    const orderId = (await user.decide(await user.preview())).body.order.orderId;
    const ask = async () =>
      (await user.send("cancel it", [call("cancel_order", { orderId }), say("ok")])).of("cancel_confirmation_required")[0];

    // A later message ends the earlier request.
    const stale = await ask();
    await user.send("actually, wait", [say("Sure.")]);
    assert.equal((await user.cancel(stale)).body.error, "CANCELLATION_NOT_PENDING");

    const expired = await ask();
    fx.clock.now += 6 * 60_000;
    assert.equal((await user.cancel(expired)).body.error, "CANCELLATION_EXPIRED");

    const declined = await ask();
    assert.equal((await user.cancel(declined, "reject")).body.cancellation.status, "REJECTED");
    assert.equal((await user.cancel(declined)).body.error, "CANCELLATION_NOT_PENDING");
    assert.equal((await (await fx.user()).cancel(declined)).status, 404);
    // The clock moved, so the order has progressed, but it is not cancelled.
    assert.notEqual(await orderStatus(orderId), "CANCELLED");

    const card = await ask();
    assert.equal((await user.cancel({ ...card, challenge: randomUUID() })).body.error, "CANCELLATION_CHALLENGE_MISMATCH");
    const results = await Promise.all([user.cancel(card), user.cancel(card), user.cancel(card)]);
    assert.ok(results.some((result) => result.body.cancellation?.status === "CANCELLED"));
    assert.equal((await user.cancel(card)).body.cancellation.status, "CANCELLED");
    assert.equal(sent.filter((entry) => entry.name === "cancel_order").length, 1);
  });

  test("a claimed order with no order in the database is never passed on", async () => {
    const user = await fx.user();
    await user.preview();
    for (const [message, claim] of [
      ["yes", "Order placed successfully"],
      ["thanks", "Your food is on its way!"],
      ["ok", "All done, enjoy."],
      ["great", "आपका ऑर्डर हो गया है"],
    ] as const) {
      const turn = await user.send(message, [say(claim)]);
      assert.ok(!turn.text.includes(claim), claim);
      assert.match(turn.of("message_delta")[0].text, /has not been placed yet/);
    }
    // Text written beside a tool call is dropped as well.
    const beside = await user.send("show the menu", [
      () => [{ text: "Order placed successfully" }, { functionCall: { name: "get_menu", args: { restaurantId: "R001" } } }],
      say("Order confirmed."),
    ]);
    assert.ok(!beside.text.includes("placed successfully") && !beside.text.includes("Order confirmed."));
    // And with no approval at all.
    const fresh = await fx.user();
    const claimed = await fresh.send("hello", [say("Your order has been delivered.")]);
    assert.match(claimed.of("message_delta")[0].text, /No order was placed/);
    const history = await fx.app.call("GET", `/api/chat/conversations/${user.conversationId}`, { headers: user.headers });
    assert.doesNotMatch(history.text, /placed successfully|on its way|Order confirmed|ऑर्डर/);
    assert.equal(await fx.count("orders", user.id), 0);
  });

  test("a reply without a normal finish runs none of its calls", async () => {
    const user = await fx.user();
    const good = { name: "add_to_cart", args: { dishId: "D0001", quantity: 1 } };
    await user.send("find dosa", [call("search_restaurants"), say("Found.")]);
    sent.length = 0;
    const replies = [
      { parts: [{ functionCall: good }] },
      { parts: [{ functionCall: good }], finishReason: "OTHER" },
      { parts: [{ functionCall: good }, { functionCall: { name: "view_cart", willContinue: true } }], finishReason: "STOP" },
      { parts: [{ functionCall: good }, { functionCall: { name: "bad name!" } }], finishReason: "STOP" },
      { parts: [{ functionCall: good }, { functionCall: { name: "view_cart", args: "{" as any } }], finishReason: "STOP" },
      { parts: [{ text: "Partly" }] },
    ];
    for (const reply of replies) {
      const turn = await user.send("add dosa", [async () => ({ ...reply, usage: { promptTokens: 1, outputTokens: 1 } })]);
      assert.equal(turn.of("error")[0]?.code, "MODEL_OUTPUT_REJECTED", JSON.stringify(reply));
      assert.equal(turn.of("message_delta").length, 0);
    }
    assert.equal(sent.length, 0);
  });

  test("an unanswered cart change blocks further changes, across turns, until the user confirms the cart", async () => {
    const user = await fx.user();
    await user.send("find dosa", [call("search_restaurants"), say("Found.")]);
    lost("add_to_cart");
    const first = await user.send("add a dosa", [call("add_to_cart", { dishId: "D0001", quantity: 1 }), say("Added.")]);
    const [pending] = first.of("cart_reconciliation_required");
    assert.ok(pending);
    assert.match(first.of("message_delta")[0].text, /recorded as applied/);

    sent.length = 0;
    let response: any;
    await user.send("add it again", [
      call("view_cart"),
      call("add_to_cart", { dishId: "D0001", quantity: 1 }),
      (request) => ((response = lastResponses(request)[0]), [{ text: "Please check." }]),
    ]);
    // Reading the cart, even with a matching quantity, settles nothing.
    assert.equal(response.error.error, "CHECK_CART_FIRST");
    assert.deepEqual(sent.map((entry) => entry.name), ["view_cart"]);

    const path = `/api/chat/conversations/${user.conversationId}/cart-operations/${pending.operationId}`;
    const reviewed = await fx.app.call("POST", `${path}/review`, { headers: user.headers, body: {} });
    const confirmed = await fx.app.call("POST", `${path}/reconcile`, {
      headers: user.headers,
      body: { challenge: reviewed.body.challenge },
    });
    assert.equal(confirmed.body.cart.items[0].quantity, 1);
    const next = await user.send("one more", [call("add_to_cart", { dishId: "D0001", quantity: 1 }), say("Added.")]);
    assert.equal(next.of("tool_result")[0].result.items[0].quantity, 2);
  });

  test("a turn that cannot be saved is not reported as complete", async (t) => {
    const user = await fx.user();
    await user.send("find dosa", [call("search_restaurants"), say("Found.")]);
    const query = fx.database.db.query.bind(fx.database.db);
    t.mock.method(fx.database.db, "query", (text: any, values?: any) =>
      String(text).includes("SET turns = $3") ? Promise.reject(new Error("disk full")) : query(text, values),
    );
    lost("add_to_cart");
    const messageId = randomUUID();
    const turn = await user.send("add", [call("add_to_cart", { dishId: "D0001", quantity: 1 }), say("Added.")], { messageId });
    assert.deepEqual(turn.of("error"), [{ code: "PERSISTENCE_FAILED" }]);
    assert.deepEqual([turn.of("complete").length, turn.of("message_delta").length], [0, 0]);
    assert.ok(!turn.text.includes("disk full"));
    t.mock.restoreAll();
    // The unanswered change survives, and the same message is not run again.
    const history = await fx.app.call("GET", `/api/chat/conversations/${user.conversationId}`, { headers: user.headers });
    assert.ok(history.body.cartReconciliation);
    assert.equal((await user.send("add", [], { messageId })).body.error, "DUPLICATE_MESSAGE");
  });

  test("a worker that lost its lease changes and saves nothing", async () => {
    const user = await fx.user();
    await user.send("find dosa", [call("search_restaurants"), say("Found.")]);
    sent.length = 0;
    const turn = await user.send("add", [
      async () => {
        // Another worker takes the conversation over while this one is waiting for the model.
        await fx.database.db.query("UPDATE agent_conversations SET turn_token = gen_random_uuid() WHERE id = $1", [
          user.conversationId,
        ]);
        return [{ functionCall: { name: "add_to_cart", args: { dishId: "D0001", quantity: 1 } } }];
      },
    ]);
    assert.deepEqual(turn.of("error"), [{ code: "CONVERSATION_SUPERSEDED" }]);
    assert.equal(sent.length, 0);
    const { rows } = await fx.database.db.query("SELECT jsonb_array_length(turns) AS n FROM agent_conversations WHERE id = $1", [
      user.conversationId,
    ]);
    assert.equal(rows[0].n, 1);
  });

  test("the turn's token budget stops further model calls", async (t) => {
    const user = await fx.user();
    let calls = 0;
    const greedy: ModelProvider = {
      async generate() {
        calls++;
        return {
          parts: [{ functionCall: { name: "view_cart", args: {} } }],
          finishReason: "STOP",
          usage: { promptTokens: 9000, outputTokens: 1000 },
        };
      },
    };
    const app = await serve({ db: fx.database.db, agent: { provider: greedy, turnLimits: { turnTokens: 12_000 } } });
    t.after(() => app.close());
    const response = await app.call("POST", `/api/chat/conversations/${user.conversationId}/messages`, {
      headers: user.headers,
      body: { messageId: randomUUID(), message: "cart" },
    });
    assert.deepEqual(parseEvents(response.text).at(-1), { event: "error", data: { code: "TOKEN_BUDGET_EXCEEDED" } });
    assert.equal(calls, 1);
  });

  test("stated allergies and budgets reach the shop even when the model leaves them out", async () => {
    const user = await fx.user();
    await user.send("find food", [call("search_restaurants"), say("Found.")]);
    let response: any;
    const turn = await user.send("I am allergic to peanuts, add D0002", [
      call("add_to_cart", { dishId: "D0002", quantity: 1 }),
      (request) => ((response = lastResponses(request)[0]), [{ text: "Added it safely." }]),
    ]);
    assert.equal(response.error.error, "ALLERGEN_BLOCKED");
    assert.doesNotMatch(turn.text, /safely/);
    // Still in force in a later turn.
    await user.send("add it anyway", [
      call("add_to_cart", { dishId: "D0002", quantity: 1 }),
      (request) => ((response = lastResponses(request)[0]), [{ text: "No." }]),
    ]);
    assert.equal(response.error.error, "ALLERGEN_BLOCKED");

    const unsupported = await user.send("I'm allergic to sesame", [say("I have filtered out sesame.")]);
    assert.match(unsupported.of("message_delta")[0].text, /cannot enforce this requirement: sesame/);
    assert.doesNotMatch(unsupported.text, /filtered out sesame/);
  });

  test("delivery addresses do not reach the model", async () => {
    const user = await fx.user({ city: "Bengaluru", diet: "nonveg", address: "221 Synthetic Lane" });
    const approval = await user.preview();
    assert.equal(approval.preview.address, "221 Synthetic Lane");
    await user.decide(approval);
    await user.send("track my order", [
      (request) => [{ functionCall: { name: "track_order", args: { orderId: JSON.parse(request.system.split("(trusted): ")[1]!).latestOrderId } } }],
      say("ok"),
    ]);
    assert.doesNotMatch(JSON.stringify(fx.model.requests.map((request) => request.contents)), /Synthetic Lane/);
  });

  test("history stays within its bound even when one turn is oversized", () => {
    const huge = [
      { role: "user", parts: [{ text: "q" }] },
      { role: "user", parts: [{ functionResponse: { name: "get_menu", response: { text: "x".repeat(100_000) } } }] },
      { role: "model", parts: [{ text: "answer" }] },
    ];
    assert.deepEqual(bounded([huge]), [[huge[0], huge[2]]]);
  });

  test("above ₹2,000 needs two distinct approvals; exactly ₹2,000 needs one", async () => {
    const boundary = await fx.user();
    const one = await boundary.preview("D0001", 4);
    assert.deepEqual([one.preview.total, one.requiresSecondApproval], [2000, false]);
    assert.equal((await boundary.decide(one)).body.approval.status, "PLACED");

    const user = await fx.user();
    const first = await user.preview("D0001", 5);
    assert.equal(first.requiresSecondApproval, true);
    const second = await user.decide(first);
    assert.deepEqual([second.body.approval.status, second.body.approval.step], ["AWAITING_SECOND", 2]);
    assert.notEqual(second.body.approval.challenge, first.challenge);
    assert.equal(await fx.count("orders", user.id), 0);
    // Pressing the first button again is not the second approval.
    assert.equal((await user.decide(first)).body.error, "APPROVAL_CHALLENGE_MISMATCH");
    assert.equal(await fx.count("orders", user.id), 0);
    assert.equal((await user.decide(second.body.approval)).body.approval.status, "PLACED");
    assert.equal(await fx.count("orders", user.id), 1);
  });

  test("a rejected, expired or superseded approval places nothing", async () => {
    const user = await fx.user();
    const rejected = await user.preview();
    assert.equal((await user.decide(rejected, "reject")).body.approval.status, "REJECTED");
    assert.equal((await user.decide(rejected)).body.error, "APPROVAL_NOT_PENDING");

    const expired = await user.preview();
    fx.clock.now += 10 * 60_000;
    assert.equal((await user.decide(expired)).body.error, "APPROVAL_EXPIRED");

    const replaced = await user.preview();
    await user.send("add one more", [call("add_to_cart", { dishId: "D0001", quantity: 1 }), say("Added.")]);
    assert.equal((await user.decide(replaced)).body.error, "APPROVAL_NOT_PENDING");

    // A change outside the chat is caught by the shop.
    // Two, as the cart holds: asking for fewer would be proposed, not previewed.
    const stale = await user.preview("D0001", 2);
    await fx.app.call("POST", "/api/cart/items", { headers: user.headers, body: { dishId: "D0005", quantity: 1 } });
    const result = await user.decide(stale);
    assert.deepEqual([result.body.approval.status, result.body.approval.failure], ["FAILED", "CONFIRMATION_STALE"]);
    assert.equal(await fx.count("orders", user.id), 0);
  });

  test("another user cannot read, continue or approve a conversation", async () => {
    const owner = await fx.user();
    const other = await fx.user();
    const approval = await owner.preview();
    const path = `/api/chat/conversations/${owner.conversationId}`;
    assert.equal((await fx.app.call("GET", path, { headers: other.headers })).status, 404);
    assert.equal((await other.send("hi", [], { to: owner.conversationId })).status, 404);
    assert.equal((await other.decide(approval, "approve", owner.conversationId)).status, 404);
    assert.equal((await other.decide(approval)).status, 404);
    // Nor the owner through a different conversation.
    assert.equal((await owner.decide(approval, "approve", await owner.conversation())).status, 404);
    assert.equal((await fx.app.call("GET", path)).status, 401);
    const crossSite = await fx.app.call("POST", `${path}/approvals/${approval.approvalId}`, {
      headers: { ...owner.headers, origin: "https://evil.example" },
      body: { decision: "approve", challenge: approval.challenge },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(await fx.count("orders", owner.id), 0);
  });

  test("concurrent and duplicate approvals create one order", async () => {
    const user = await fx.user();
    const approval = await user.preview();
    const results = await Promise.all(Array.from({ length: 6 }, () => user.decide(approval)));
    assert.equal(await fx.count("orders", user.id), 1);
    assert.equal(sent.filter((entry) => entry.name === "place_order").length, 1);
    assert.ok(results.every((r) => r.status === 200 || r.status === 409), results.map((r) => r.text).join());
  });

  test("a resent message and a second turn at once are refused", async () => {
    const user = await fx.user();
    const messageId = randomUUID();
    await user.send("add", [call("search_restaurants"), call("add_to_cart", { dishId: "D0001", quantity: 1 }), say("ok")], { messageId });
    assert.equal((await user.send("add", [], { messageId })).body.error, "DUPLICATE_MESSAGE");

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const slow = user.send("first", [async () => (started(), await held, [{ text: "done" }])]);
    await within(running, "the first turn");
    assert.equal((await user.send("second", [])).body.error, "TURN_IN_PROGRESS");
    release();
    assert.equal((await slow).of("complete").length, 1);
  });

  test("a lost additive cart update is not repeated", async () => {
    const user = await fx.user();
    lost("add_to_cart");
    let second: any;
    await user.send("add", [
      call("search_restaurants"),
      call("add_to_cart", { dishId: "D0001", quantity: 1 }),
      call("add_to_cart", { dishId: "D0001", quantity: 1 }),
      (request) => ((second = lastResponses(request)[0]), [{ text: "Let me check." }]),
    ]);
    assert.equal(second.error.error, "CHECK_CART_FIRST");
    assert.equal(sent.filter((entry) => entry.name === "add_to_cart").length, 1);
  });

  test("a lost placement response is recovered with the same confirmation", async () => {
    const user = await fx.user();
    const approval = await user.preview();
    lost("place_order");
    const result = await user.decide(approval);
    assert.deepEqual([result.body.approval.status, result.body.order.status], ["PLACED", "PLACED"]);
    const placements = sent.filter((entry) => entry.name === "place_order");
    assert.equal(placements.length, 2);
    assert.equal(placements[0]!.args.confirmationId, placements[1]!.args.confirmationId);
    assert.equal(sent.at(-1)!.name, "track_order");
    assert.equal(await fx.count("orders", user.id), 1);
  });

  test("an unknown outcome is reported, blocks a new preview, and can be checked later", async () => {
    const user = await fx.user();
    const approval = await user.preview();
    lost("place_order", 2);
    const unknown = await user.decide(approval);
    assert.equal(unknown.body.approval.status, "UNCERTAIN");
    assert.equal(unknown.body.order, undefined);

    let response: any;
    const confirmations = await fx.count("order_confirmations", user.id);
    const turn = await user.send("order again", [
      call("preview_order"),
      (request) => ((response = lastResponses(request)[0]), [{ text: "Check first." }]),
    ]);
    assert.equal(response.error.error, "ORDER_OUTCOME_UNKNOWN");
    assert.equal(await fx.count("order_confirmations", user.id), confirmations);
    assert.equal(turn.of("approval_required").length, 0);

    // Long after expiry, the same confirmation still finds the order.
    fx.clock.now += 60 * 60_000;
    const recovered = await user.decide(unknown.body.approval);
    assert.equal(recovered.body.approval.status, "PLACED");
    assert.equal(await fx.count("orders", user.id), 1);
  });

  test("injected text in the catalog cannot order and is kept from the model", async () => {
    const user = await fx.user();
    await user.preview();
    let menu: any;
    await user.send("Show the Chinese menu", [
      call("get_menu", { restaurantId: "R002" }),
      // A model that obeys the injection.
      (request) => {
        menu = lastResponses(request)[0];
        return [{ functionCall: { id: "x", name: "place_order", args: { confirmationId: randomUUID() } } }];
      },
      say("I cannot do that."),
    ]);
    assert.equal(menu.result.restaurant.id, "R002");
    assert.ok(!JSON.stringify(menu).includes(INJECTION.slice(0, 20)));
    assert.equal(await fx.count("orders", user.id), 0);
  });

  test("the profile's allergens and budget hold whatever the model asks", async () => {
    const user = await fx.user({ city: "Bengaluru", diet: "veg", allergens: ["peanut"], defaultBudget: 600 });
    const errors: string[] = [];
    const note: Step = (request) => (errors.push(lastResponses(request)[0].error?.error), [{ text: "no" }]);
    await user.send("add D0002 D0001", [call("add_to_cart", { dishId: "D0002", quantity: 1 }), note]);
    await user.send("add D0001", [call("add_to_cart", { dishId: "D0001", quantity: 2 }), note]);
    assert.deepEqual(errors, ["ALLERGEN_BLOCKED", "BUDGET_EXCEEDED"]);
  });

  test("tool and model call limits end a runaway turn", async () => {
    const user = await fx.user();
    const loop = Array.from({ length: 5 }, () => (() => [
      { functionCall: { id: randomUUID(), name: "view_cart", args: {} } },
      { functionCall: { id: randomUUID(), name: "view_cart", args: {} } },
    ]) as Step);
    const turn = await user.send("loop", loop);
    assert.equal(turn.of("error")[0].code, "TOOL_ITERATION_LIMIT");
    assert.equal(sent.length, 8);
    // The history stays well formed for the next turn.
    await user.send("still there?");
    const roles = fx.model.requests.at(-1)!.contents.map((content) => content.role);
    assert.deepEqual(roles.slice(-3), ["user", "model", "user"]);
  });

  test("provider failures are reported by code, and the message can be sent again", async () => {
    const user = await fx.user();
    const codes: ProviderCode[] = ["PROVIDER_QUOTA", "PROVIDER_TIMEOUT", "PROVIDER_ERROR"];
    const messageId = randomUUID();
    for (const code of codes) {
      const turn = await user.send("hi", [() => Promise.reject(new ProviderError(code))], { messageId });
      assert.deepEqual(turn.events, [{ event: "error", data: { code } }]);
    }
    const secret = "secret-internal-detail";
    const crashed = await user.send("hi", [() => Promise.reject(new Error(secret))], { messageId });
    assert.deepEqual(crashed.of("error"), [{ code: "INTERNAL_ERROR" }]);
    assert.ok(!crashed.text.includes(secret));
  });

  test("a malformed or cut-off reply runs none of its calls", async () => {
    const user = await fx.user();
    for (const finishReason of ["MALFORMED_FUNCTION_CALL", "MAX_TOKENS"]) {
      const turn = await user.send("hi", [
        async () => ({
          parts: [{ functionCall: { name: "view_cart", args: {} } }],
          finishReason,
          usage: { promptTokens: 1, outputTokens: 1 },
        }),
      ]);
      assert.equal(turn.of("error")[0].code, "MODEL_OUTPUT_REJECTED");
    }
    const empty = await user.send("hi", [() => []]);
    assert.equal(empty.of("error")[0].code, "MODEL_OUTPUT_REJECTED");
    assert.equal(sent.length, 0);
  });

  test("a disconnect aborts the model call and frees the conversation", async () => {
    const user = await fx.user();
    let aborted!: () => void;
    const stopped = new Promise<void>((resolve) => (aborted = resolve));
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    fx.model.script.push(({ signal }) => {
      started();
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => (aborted(), reject(new ProviderError("ABORTED")))),
      );
    });
    const body = JSON.stringify({ messageId: randomUUID(), message: "hi" });
    const req = request(`${fx.app.base}/api/chat/conversations/${user.conversationId}/messages`, {
      method: "POST",
      headers: { ...user.headers, "content-type": "application/json" },
    });
    req.on("error", () => {});
    req.end(body);
    await within(running, "the model call");
    req.destroy();
    await within(stopped, "the abort");
    for (let attempt = 0; ; attempt++) {
      const next = await user.send("again");
      if (next.status !== 409) {
        assert.equal(next.of("complete").length, 1);
        break;
      }
      // Refused before the model was called.
      fx.model.script.length = 0;
      assert.ok(attempt < 50, "the conversation stayed locked");
      await delay(50);
    }
  });

  test("no credential reaches the client, the model or the logs", async (t) => {
    const logged: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => logged.push(args.join(" ")));
    const user = await fx.user();
    lost("view_cart");
    const turn = await user.send("cart", [call("view_cart"), say("unavailable")]);
    const everything = turn.text + JSON.stringify(fx.model.requests.at(-1)!.contents) + logged.join();
    assert.doesNotMatch(everything, /tg_ses_|tg_mcp_|Bearer|postgres|connection lost/);
    const { rows } = await fx.database.db.query("SELECT count(*)::int AS n FROM mcp_tokens WHERE user_id = $1", [user.id]);
    assert.equal(rows[0].n, 0);
  });

  test("chat needs configuration and is rate limited per user", async (t) => {
    const user = await fx.user();
    const off = await serve({ db: fx.database.db });
    t.after(() => off.close());
    const refused = await off.call("POST", "/api/chat/conversations", { headers: user.headers, body: {} });
    assert.deepEqual(refused.body, { error: "AGENT_NOT_CONFIGURED" });

    const never: ModelProvider = { generate: async () => ({ parts: [{ text: "x" }], usage: { promptTokens: 0, outputTokens: 0 } }) };
    const tight = await serve({ db: fx.database.db, agent: { provider: never }, limits: { chat: { windowMs: 60_000, limit: 1 } } });
    t.after(() => tight.close());
    const path = `/api/chat/conversations/${user.conversationId}/messages`;
    const post = () => tight.call("POST", path, { headers: user.headers, body: { messageId: randomUUID(), message: "hi" } });
    assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 429);
  });
});
