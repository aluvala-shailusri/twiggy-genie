/**
 * Regressions for audit findings F-01 to F-04: what an operation attempted is bound before it is
 * sent, and its outcome is reported per action. Scripted model, disposable PostgreSQL.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import type { Part } from "../src/agent/provider.js";
import type { OpenTools } from "../src/agent/tools.js";
import { agentFixture, call, lastResponses, say, type Step } from "./agent-helpers.js";
import { within } from "./helpers.js";

type Result = ReturnType<Awaited<ReturnType<OpenTools>>["call"]>;
let fault: ((name: string, real: () => Result, args: Record<string, unknown>) => Result) | undefined;
const sent: Record<string, unknown>[] = [];
const wrapTools = (open: OpenTools): OpenTools => async (...opening) => {
  const session = await open(...opening);
  return {
    ...session,
    call(name, args) {
      if (name === "add_to_cart") sent.push(args);
      const real = () => session.call(name, args);
      return fault ? fault(name, real, args) : real();
    },
  };
};

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};

const add = (dishId = "D0001", quantity = 1, extra: Record<string, unknown> = {}) =>
  call("add_to_cart", { dishId, quantity, ...extra });
const batch =
  (...adds: [string, number][]): Step =>
  () =>
    adds.map(([dishId, quantity]): Part => ({
      functionCall: { id: randomUUID(), name: "add_to_cart", args: { dishId, quantity } },
    }));
/** Proposes one batch, then ends the turn. Which request takes which step does not matter. */
const acting =
  (adds: Step): Step =>
  (request) =>
    request.contents.at(-1)!.parts!.some((part) => part.functionResponse) ? [{ text: "NONE" }] : (adds(request) as Part[]);

const PEANUT = { city: "Bengaluru", diet: "nonveg", allergens: ["peanut"] };

describe("operation outcomes", () => {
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
  const ledger = async (user: User, operationId: string) =>
    (await rows("SELECT * FROM agent_operations WHERE user_id = $1 AND operation_id = $2", [user.id, operationId]))[0];
  const actions = async (user: User, operationId: string) =>
    (await ledger(user, operationId)).actions.map((a: any) => [a.dishId, a.quantity, a.state, a.error ?? undefined]);
  const reply = (turn: Turn) => (turn.of("message_delta")[0]?.text ?? "") as string;
  const statuses = (turn: Turn) => turn.of("operation_status").map((data) => [data.status, data.replay]);
  const stored = async (user: User, conversationId = user.conversationId) =>
    (await fx.app.call("GET", `/api/chat/conversations/${conversationId}`, { headers: user.headers })).body.messages
      .filter((m: any) => m.role === "assistant")
      .at(-1).text as string;
  const allow = (user: User) =>
    fx.app.call("PATCH", "/api/profile", { headers: user.headers, body: { allergens: [] } });

  // ------------------------------------------------------------------ F-01

  /** "add 1 D0002" refused for the allergen, after which the user removes the restriction. */
  async function refusedOnce() {
    const user = await fx.user(PEANUT);
    const operationId = randomUUID();
    const message = "add 1 D0002";
    const first = await user.send(message, [add("D0002"), say("NONE")], { operationId });
    assert.deepEqual(statuses(first), [["REJECTED", false]], first.text);
    await allow(user);
    sent.length = 0;
    return { user, operationId, message };
  }

  for (const [what, step] of [
    ["quantity", add("D0002", 3)],
    ["dish", add("D0001")],
    ["replacement of the cart", add("D0002", 1, { replaceCart: true })],
    ["meaning of the quantity", call("add_to_cart", { dishId: "D0002", setQuantity: 1 })],
    ["set of dishes", batch(["D0002", 1], ["D0001", 1])],
  ] as const) {
    test(`F-01: a retry that changes the ${what} is a conflict and changes nothing`, async () => {
      const { user, operationId, message } = await refusedOnce();
      // The search makes the other dish one the assistant may name.
      const retry = await user.send(message, [call("search_restaurants"), step, say("NONE")], { operationId });
      assert.deepEqual(await cart(user), {});
      assert.deepEqual(sent, []);
      assert.deepEqual(statuses(retry), [["CONFLICT", true]], retry.text);
      assert.match(reply(retry), /nothing was changed/i);
      assert.equal(await stored(user), reply(retry));
      assert.deepEqual(await actions(user, operationId), [["D0002", 1, "REJECTED", "ALLERGEN_BLOCKED"]]);
    });
  }

  test("F-01: a retry with identical arguments is carried out", async () => {
    const { user, operationId, message } = await refusedOnce();
    const retry = await user.send(message, [add("D0002"), say("NONE")], { operationId });
    assert.deepEqual(statuses(retry), [["COMPLETED", false]], retry.text);
    assert.deepEqual(await cart(user), { D0002: 1 });
    assert.deepEqual(await actions(user, operationId), [["D0002", 1, "OK", undefined]]);
  });

  test("F-01: the arguments are recorded before the tool is called", async () => {
    const user = await fx.user();
    const operationId = randomUUID();
    let during: unknown;
    fault = async (_name, real) => {
      during = await actions(user, operationId);
      return real();
    };
    await user.send("add D0001", [add(), say("NONE")], { operationId });
    assert.deepEqual(during, [["D0001", 1, "SENT", undefined]]);
  });

  // ------------------------------------------------------------------ F-02

  for (const order of [
    ["D0001", "D0002"],
    ["D0002", "D0001"],
  ]) {
    test(`F-02: ${order.join(" then ")} is partial, initially and on replay`, async () => {
      const user = await fx.user(PEANUT);
      const operationId = randomUUID();
      const both = batch([order[0]!, 1], [order[1]!, 1]);
      const first = await user.send("add D0001 and D0002", [both, say("NONE")], { operationId });
      assert.deepEqual(await cart(user), { D0001: 1 });
      assert.deepEqual(statuses(first), [["PARTIAL", false]], first.text);
      const [status] = first.of("operation_status");
      assert.deepEqual(status.changes.map((c: any) => c.dishId), ["D0001"]);
      assert.deepEqual(status.rejected.map((c: any) => [c.dishId, c.error]), [["D0002", "ALLERGEN_BLOCKED"]]);
      assert.match(reply(first), /only part.*Done:.*Plain Dosa.*Not done:.*ALLERGEN_BLOCKED/is);
      assert.equal(await stored(user), reply(first));
      assert.deepEqual(
        (await actions(user, operationId)).sort(),
        [
          ["D0001", 1, "OK", undefined],
          ["D0002", 1, "REJECTED", "ALLERGEN_BLOCKED"],
        ],
      );

      // Even with the restriction gone, the replay sends neither.
      await allow(user);
      sent.length = 0;
      const to = await user.conversation();
      const again = await user.send("add D0001 and D0002", [both, say("NONE")], { operationId, to });
      assert.deepEqual(statuses(again), [["PARTIAL", true]], again.text);
      assert.deepEqual(again.of("operation_status")[0].rejected, status.rejected);
      assert.match(reply(again), /Done:.*Plain Dosa.*Not done:.*ALLERGEN_BLOCKED/is);
      assert.doesNotMatch(reply(again), /already carried out/i);
      assert.equal(await stored(user, to), reply(again));
      assert.deepEqual(sent, []);
      assert.deepEqual(await cart(user), { D0001: 1 });
    });
  }

  // ------------------------------------------------------------------ F-03

  const loseAnswer = () => {
    fault = async (_name, real) => {
      fault = undefined;
      await real();
      throw new Error("connection lost");
    };
  };
  const UNKNOWN = /could not (tell|confirm)/i;

  test("F-03: a change the ledger records as committed is never called unknown", async () => {
    const user = await fx.user();
    const operationId = randomUUID();
    loseAnswer();
    const lost = await user.send("add D0001", [add(), say("NONE")], { operationId });
    assert.deepEqual(statuses(lost), [["COMPLETED", false]], lost.text);
    assert.doesNotMatch(reply(lost), UNKNOWN);
    assert.doesNotMatch(reply(lost), /not carried out|Cart updated/);
    assert.match(reply(lost), /recorded as applied/i);
    // The user still checks the cart before anything else is changed.
    assert.equal(lost.of("cart_reconciliation_required").length, 1);

    const to = await user.conversation();
    const again = await user.send("add D0001", [add(), say("NONE")], { operationId, to });
    assert.deepEqual(statuses(again), [["COMPLETED", true]], again.text);
    assert.match(reply(again), /already carried out/i);
    assert.doesNotMatch(reply(again), UNKNOWN);
    assert.deepEqual(await cart(user), { D0001: 1 });
  });

  test("F-03: an unrelated change without a known result is still reported", async () => {
    const user = await fx.user();
    const operationId = randomUUID();
    await user.send("add D0001", [add(), say("NONE")], { operationId });
    fault = async () => {
      throw new Error("connection lost");
    };
    const other = await user.send("add D0005", [add("D0005"), say("NONE")]);
    assert.deepEqual(statuses(other), [["UNCERTAIN", false]], other.text);
    assert.match(reply(other), UNKNOWN);
    fault = undefined;
    const to = await user.conversation();
    const again = await user.send("add D0001", [add(), say("NONE")], { operationId, to });
    assert.match(reply(again), /already carried out/i);
    assert.match(reply(again), /could not tell/i);
    assert.equal(again.of("cart_reconciliation_required").length, 1);
  });

  // ------------------------------------------------------------------ F-04

  for (const [what, profile, expected] of [
    ["accepted", { city: "Bengaluru", diet: "nonveg" }, { D0002: 1 }],
    ["refused", PEANUT, {}],
  ] as const) {
    test(`F-04: three simultaneous requests, ${what}: each is told a status`, async () => {
      const user = await fx.user(profile);
      const ids = { operationId: randomUUID(), messageId: randomUUID() };
      const targets = [user.conversationId, await user.conversation(), await user.conversation()];
      for (let i = 0; i < targets.length * 2; i++) fx.model.script.push(acting(add("D0002")));
      const turns = await Promise.all(targets.map((to) => user.send("add D0002", [], { ...ids, to })));
      fx.model.script.length = 0;
      assert.deepEqual(turns.map((turn) => turn.of("operation_status").length), [1, 1, 1]);
      assert.deepEqual(await cart(user), expected);
    });
  }

  for (const [what, profile, status, expected] of [
    ["accepted", { city: "Bengaluru", diet: "nonveg" }, "COMPLETED", { D0002: 1 }],
    ["refused", PEANUT, "REJECTED", {}],
  ] as const) {
    test(`F-04: a request that loses the operation to one being sent is told it was ${what}`, async () => {
      const user = await fx.user(profile);
      const ids = { operationId: randomUUID(), messageId: randomUUID() };
      const [asked, answer, dispatching, resume, lost, winnerDone] = [gate(), gate(), gate(), gate(), gate(), gate()];
      // The loser is past its first look at the ledger, and waiting for the model.
      const proposes: Step = async (request) => {
        asked.open();
        await answer.opened;
        return add("D0002")(request) as Part[];
      };
      /** Ends either turn; the loser only once the winner has finished. */
      const ends: Step = async (request) => {
        if (lastResponses(request)[0].error?.error === "DUPLICATE_OPERATION") {
          lost.open();
          await winnerDone.opened;
        }
        return [{ text: "NONE" }];
      };
      fault = async (_name, real) => {
        fault = undefined;
        dispatching.open();
        await resume.opened;
        return real();
      };
      const to = await user.conversation();
      const loser = user.send("add D0002", [proposes], { ...ids, to });
      await within(asked.opened, "the loser's last check");
      const winner = user.send("add D0002", [add("D0002"), ends, ends], ids);
      try {
        await within(dispatching.opened, "the winner's dispatch");
        answer.open();
        await within(lost.opened, "the loser's refusal");
        resume.open();
        await winner;
      } finally {
        answer.open();
        resume.open();
        winnerDone.open();
      }
      const turn = await loser;
      assert.deepEqual(statuses(turn), [[status, true]], turn.text);
      assert.equal(await stored(user, to), reply(turn));
      assert.equal(sent.length, 1);
      assert.deepEqual(await cart(user), expected);
    });
  }

  test("a request that proposes only after another has finished does not take the operation over", async () => {
    const user = await fx.user();
    const operationId = randomUUID();
    const [asked, answer] = [gate(), gate()];
    const late: Step = async (request) => {
      asked.open();
      await answer.opened;
      return add()(request) as Part[];
    };
    const to = await user.conversation();
    const loser = user.send("add D0001", [late], { operationId, to });
    await within(asked.opened, "the late request's model call");
    // Its last step stays queued behind the winner's two.
    const winner = user.send("add D0001", [add(), say("NONE"), say("NONE")], { operationId });
    try {
      await winner;
    } finally {
      answer.open();
    }
    const turn = await loser;
    assert.deepEqual(await cart(user), { D0001: 1 });
    assert.equal(sent.length, 1);
    assert.deepEqual(statuses(turn), [["COMPLETED", true]], turn.text);
  });

  test("a worker that lost its lease records no attempt", async () => {
    const user = await fx.user();
    const operationId = randomUUID();
    const turn = await user.send(
      "add D0001",
      [
        async (request) => {
          await fx.database.db.query(
            "UPDATE agent_conversations SET turn_expires_at = now() - interval '1 second' WHERE id = $1",
            [user.conversationId],
          );
          return add()(request) as Part[];
        },
      ],
      { operationId },
    );
    assert.deepEqual(turn.of("error"), [{ code: "CONVERSATION_SUPERSEDED" }]);
    assert.deepEqual((await ledger(user, operationId)).actions, []);
    assert.deepEqual(await cart(user), {});
    assert.deepEqual(sent, []);
  });
});
