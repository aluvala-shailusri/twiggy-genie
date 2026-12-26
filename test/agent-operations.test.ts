/**
 * Regressions for audit findings A-01 to A-04: one logical operation per user and operation ID,
 * across every conversation. Scripted model, disposable PostgreSQL.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import type { Part } from "../src/agent/provider.js";
import type { OpenTools } from "../src/agent/tools.js";
import { agentFixture, call, say, type Step } from "./agent-helpers.js";
import { within } from "./helpers.js";

type Result = ReturnType<Awaited<ReturnType<OpenTools>>["call"]>;
let fault: ((name: string, real: () => Result) => Result) | undefined;
const sent: string[] = [];
const wrapTools = (open: OpenTools): OpenTools => async (...opening) => {
  const session = await open(...opening);
  return {
    ...session,
    call(name, args) {
      sent.push(name);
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

const add = (dishId = "D0001", quantity = 1) => call("add_to_cart", { dishId, quantity });

describe("operation identity", () => {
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
  type Turn = Awaited<ReturnType<User["send"]>>;
  const rows = async (sql: string, values: unknown[]) => (await fx.database.db.query(sql, values)).rows;
  const cart = async (user: User) =>
    Object.fromEntries(
      (await rows("SELECT dish_id, quantity FROM cart_items WHERE user_id = $1", [user.id])).map((row) => [
        row.dish_id,
        row.quantity,
      ]),
    ) as Record<string, number>;
  const ledger = (user: User, operationId: string) =>
    rows("SELECT * FROM agent_operations WHERE user_id = $1 AND operation_id = $2", [user.id, operationId]);
  /** Additions that were sent to the shop. */
  const dispatched = async (user: User) =>
    (await rows("SELECT count(*)::int AS n FROM agent_cart_ops WHERE user_id = $1", [user.id]))[0].n as number;
  const reply = (turn: Turn) => (turn.of("message_delta")[0]?.text ?? "") as string;
  const statuses = (turn: Turn) => turn.of("operation_status").map((data) => [data.status, data.replay]);
  const history = async (user: User, conversationId: string) => {
    const response = await fx.app.call("GET", `/api/chat/conversations/${conversationId}`, { headers: user.headers });
    return response.body.messages.filter((m: any) => m.role === "assistant").map((m: any) => m.text) as string[];
  };
  const turnOf = (user: User, message: string, extra: Parameters<User["send"]>[2], ...steps: Step[]) =>
    user.send(message, steps.length ? steps : [add(), say("NONE")], extra);

  /** A first, successful addition of one D0001. */
  async function added() {
    const user = await fx.user();
    const ids = { operationId: randomUUID(), messageId: randomUUID() };
    const first = await turnOf(user, "add D0001", ids);
    assert.deepEqual(statuses(first), [["COMPLETED", false]], first.text);
    assert.match(reply(first), /Cart updated/);
    return { user, ids };
  }

  /** The replay ran nothing and says so, on the stream and in the stored history. */
  async function assertReplay(user: User, turn: Turn, conversationId: string, status = "COMPLETED") {
    assert.equal(turn.of("complete").length, 1, turn.text);
    assert.deepEqual(statuses(turn), [[status, true]], turn.text);
    assert.doesNotMatch(reply(turn), /Cart updated/);
    const stored = (await history(user, conversationId)).at(-1)!;
    assert.equal(stored, reply(turn));
  }

  async function assertUnchanged(user: User) {
    assert.deepEqual(await cart(user), { D0001: 1 });
    assert.equal(await dispatched(user), 1);
  }

  test("same IDs in the same conversation are refused before anything runs", async () => {
    const { user, ids } = await added();
    const again = await user.send("add D0001", [], ids);
    assert.equal(again.body.error, "DUPLICATE_MESSAGE");
    await assertUnchanged(user);
    assert.equal((await history(user, user.conversationId)).length, 1);
  });

  test("same IDs in another conversation add nothing and report the original outcome", async () => {
    const { user, ids } = await added();
    const to = await user.conversation();
    const again = await turnOf(user, "add D0001", { ...ids, to });
    await assertReplay(user, again, to);
    assert.match(reply(again), /already carried out.*1 × Plain Dosa/i);
    await assertUnchanged(user);
    const [row, extra] = await ledger(user, ids.operationId);
    assert.equal(extra, undefined);
    assert.equal(row.state, "APPLIED");
    assert.deepEqual(row.changes, [{ dishId: "D0001", name: "Plain Dosa", quantity: 1 }]);
  });

  test("a message ID reused as the operation ID is deduplicated across conversations", async () => {
    const user = await fx.user();
    const messageId = randomUUID();
    await turnOf(user, "add D0001", { messageId });
    const to = await user.conversation();
    await assertReplay(user, await turnOf(user, "add D0001", { messageId, to }), to);
    await assertUnchanged(user);
  });

  for (const [what, message, step] of [
    ["dish", "add D0005", add("D0005")],
    ["quantity", "add 3 of D0001", add("D0001", 3)],
  ] as const) {
    test(`same IDs with a changed ${what}, same conversation: conflict`, async () => {
      const { user, ids } = await added();
      const again = await user.send(message, [], ids);
      assert.equal(again.status, 409, again.text);
      assert.equal(again.body.error, "OPERATION_CONFLICT");
      await assertUnchanged(user);
    });

    test(`same IDs with a changed ${what}, another conversation: conflict`, async () => {
      const { user, ids } = await added();
      const to = await user.conversation();
      const again = await turnOf(user, message, { ...ids, to }, step, say("NONE"));
      await assertReplay(user, again, to, "CONFLICT");
      assert.match(reply(again), /different request/i);
      assert.doesNotMatch(reply(again), /already carried out/i);
      await assertUnchanged(user);
    });
  }

  test("same operation under a new message ID: replayed, or a conflict if changed", async () => {
    const { user, ids } = await added();
    const { operationId } = ids;
    const same = await turnOf(user, "  Add   D0001 ", { operationId });
    await assertReplay(user, same, user.conversationId);
    const changed = await turnOf(user, "add D0005", { operationId }, add("D0005"), say("NONE"));
    await assertReplay(user, changed, user.conversationId, "CONFLICT");
    await assertUnchanged(user);
  });

  test("a replay may not preview or propose anything either", async () => {
    const { user, ids } = await added();
    const to = await user.conversation();
    const again = await turnOf(user, "add D0001", { ...ids, to }, call("preview_order"), say("NONE"));
    await assertReplay(user, again, to);
    assert.deepEqual(sent, ["add_to_cart"]);
    assert.equal(again.of("approval_required").length, 0);
  });

  test("a request that arrives while the first is being sent is pending, not sent again", async () => {
    const user = await fx.user();
    const operationId = randomUUID();
    const arrived = gate();
    const resume = gate();
    fault = async (name, real) => {
      fault = undefined;
      arrived.open();
      await resume.opened;
      return real();
    };
    const first = turnOf(user, "add D0001", { operationId });
    await within(arrived.opened, "the addition");
    // The first turn's last scripted reply stays behind the second turn's two.
    fx.model.script.unshift(add(), say("NONE"));
    try {
      const to = await user.conversation();
      const second = await user.send("add D0001", [], { operationId, to });
      await assertReplay(user, second, to, "PENDING");
      assert.match(reply(second), /still being processed/i);
      assert.equal(second.of("cart_reconciliation_required").length, 0);
    } finally {
      // Also when an assertion fails, so that the first turn is never left waiting.
      resume.open();
      await first;
    }
    assert.deepEqual(statuses(await first), [["COMPLETED", false]]);
    await assertUnchanged(user);
  });

  test("simultaneous requests with one operation ID change the cart once", async () => {
    const user = await fx.user();
    const operationId = randomUUID();
    const targets = [user.conversationId, await user.conversation(), await user.conversation(), await user.conversation()];
    const act: Step = (request): Part[] | Promise<Part[]> =>
      request.contents.at(-1)!.parts!.some((part) => part.functionResponse)
        ? [{ text: "NONE" }]
        : (add()(request) as Part[]);
    for (let i = 0; i < targets.length * 2; i++) fx.model.script.push(act);
    const turns = await Promise.all(targets.map((to) => user.send("add D0001", [], { operationId, to })));
    fx.model.script.length = 0;
    await assertUnchanged(user);
    assert.equal(turns.filter((turn) => /Cart updated/.test(reply(turn))).length, 1);
    assert.equal(turns.filter((turn) => statuses(turn)[0]?.[1] === true).length, 3);
    assert.equal((await ledger(user, operationId)).length, 1);
  });

  test("a lost answer to a change that happened is reconciled from the ledger", async () => {
    const user = await fx.user();
    const operationId = randomUUID();
    fault = async (_name, real) => {
      await real();
      throw new Error("connection lost");
    };
    const lost = await turnOf(user, "add D0001", { operationId });
    assert.doesNotMatch(reply(lost), /Cart updated/);
    fault = undefined;
    const to = await user.conversation();
    const again = await turnOf(user, "add D0001", { operationId, to });
    await assertReplay(user, again, to);
    await assertUnchanged(user);
  });

  test("a change with no known outcome is never retried, even after the cart is confirmed", async () => {
    const user = await fx.user();
    const operationId = randomUUID();
    fault = async () => {
      throw new Error("connection lost");
    };
    const lost = await turnOf(user, "add D0001", { operationId });
    fault = undefined;
    const to = await user.conversation();
    const again = await turnOf(user, "add D0001", { operationId, to });
    await assertReplay(user, again, to, "UNCERTAIN");
    assert.match(reply(again), /could not confirm/i);

    const [{ operationId: id }] = lost.of("cart_reconciliation_required");
    const path = `/api/chat/conversations/${user.conversationId}/cart-operations/${id}`;
    const review = await fx.app.call("POST", `${path}/review`, { headers: user.headers, body: {} });
    const body = { challenge: review.body.challenge };
    assert.equal((await fx.app.call("POST", `${path}/reconcile`, { headers: user.headers, body })).status, 200);
    await assertReplay(user, await turnOf(user, "add D0001", { operationId, to }), to, "UNCERTAIN");
    assert.deepEqual(await cart(user), {});
    assert.equal(await dispatched(user), 1);
  });

  test("one operation may add several dishes, once", async () => {
    const user = await fx.user();
    const operationId = randomUUID();
    const both: Step = () =>
      ["D0001", "D0005"].map((dishId): Part => ({
        functionCall: { id: randomUUID(), name: "add_to_cart", args: { quantity: 1, dishId } },
      }));
    await turnOf(user, "add D0001 and D0005", { operationId }, both, say("NONE"));
    const to = await user.conversation();
    const again = await turnOf(user, "add D0001 and D0005", { operationId, to }, both, say("NONE"));
    await assertReplay(user, again, to);
    assert.match(reply(again), /1 × Plain Dosa, 1 × Mint/);
    assert.deepEqual(await cart(user), { D0001: 1, D0005: 1 });
    assert.equal(await dispatched(user), 2);
  });

  test("a new operation ID repeats the addition, and other users are independent", async () => {
    const { user, ids } = await added();
    const repeat = await turnOf(user, "add D0001", { operationId: randomUUID() });
    assert.match(reply(repeat), /Cart updated/);
    assert.deepEqual(await cart(user), { D0001: 2 });
    const other = await fx.user();
    const theirs = await turnOf(other, "add D0001", ids);
    assert.deepEqual(statuses(theirs), [["COMPLETED", false]], theirs.text);
    assert.deepEqual(await cart(other), { D0001: 1 });
  });

  test("a definite refusal changes nothing and leaves the same request retryable", async () => {
    const user = await fx.user({ city: "Bengaluru", diet: "nonveg", allergens: ["peanut"] });
    const operationId = randomUUID();
    const refused = await turnOf(user, "add D0002", { operationId }, add("D0002"), say("NONE"));
    assert.deepEqual(statuses(refused), [["REJECTED", false]], refused.text);
    assert.equal((await ledger(user, operationId))[0].state, "REJECTED");
    const other = await turnOf(user, "add D0001", { operationId });
    assert.deepEqual(statuses(other), [["CONFLICT", true]]);
    await fx.app.call("PATCH", "/api/profile", { headers: user.headers, body: { allergens: [] } });
    const retried = await turnOf(user, "add D0002", { operationId }, add("D0002"), say("NONE"));
    assert.deepEqual(statuses(retried), [["COMPLETED", false]], retried.text);
    assert.deepEqual(await cart(user), { D0002: 1 });
  });

  // ------------------------------------------------------------------ A-03

  for (const message of [
    "don't add the plain dosa, D0001",
    "I don't want the dosa. D0001",
    "do not add D0001 to my cart",
  ]) {
    test(`'${message}' is not added`, async () => {
      const user = await fx.user();
      const turn = await turnOf(user, message, {});
      assert.deepEqual(await cart(user), {});
      assert.match(reply(turn), /you said not to add/i);
    });
  }

  test("rejecting one dish does not block another, or a reduction", async () => {
    const user = await fx.user();
    await turnOf(user, "don't add the chicken curry, add D0001", {});
    assert.deepEqual(await cart(user), { D0001: 1 });
    // A second line, so that removing the first does not empty the cart.
    await turnOf(user, "add D0005", {}, add("D0005"), say("NONE"));
    const removal = await turnOf(
      user,
      "I don't want the dosa, remove D0001",
      {},
      call("add_to_cart", { dishId: "D0001", setQuantity: 0 }),
      say("NONE"),
    );
    const [fewer] = removal.of("cart_replacement_confirmation_required");
    const confirmed = await fx.app.call("POST", `/api/chat/conversations/${user.conversationId}/cart-proposals/${fewer.proposalId}`, {
      headers: user.headers,
      body: { decision: "confirm" },
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.deepEqual(await cart(user), { D0005: 1 });
  });

  // ------------------------------------------------------------------ A-04

  test("a pause is described as the assistant's own, not every channel's", async () => {
    for (const message of ["I have a nut allergy", "I am allergic to sesame"]) {
      const user = await fx.user();
      const turn = await user.send(message, [say("NONE")]);
      assert.match(reply(turn), /only to this assistant/i);
      assert.match(reply(turn), /app or connected tools is not paused/i);
      assert.equal(turn.of("restriction_clarification_required")[0].scope, "ASSISTANT_ONLY");
    }
  });
});
