/**
 * An operation's first attempted arguments are frozen, the model cannot discard a cart, and a request never takes over an attempt that was under way when it began.
 * Real HTTP routes, scripted model, disposable PostgreSQL.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";
import type { Part } from "../src/agent/provider.js";
import type { OpenTools } from "../src/agent/tools.js";
import { agentFixture, call, lastResponses, say, type Step } from "./agent-helpers.js";
import { within } from "./helpers.js";

type Result = ReturnType<Awaited<ReturnType<OpenTools>>["call"]>;
let fault: ((name: string, real: () => Result) => Result) | undefined;
const sent: Record<string, unknown>[] = [];
const wrapTools = (open: OpenTools): OpenTools => async (...opening) => {
  const session = await open(...opening);
  return {
    ...session,
    call(name, args) {
      if (name === "add_to_cart") sent.push(args);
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

const PEANUT = { city: "Bengaluru", diet: "nonveg", allergens: ["peanut"] };

describe("frozen actions and operation ownership", () => {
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
    (await ledger(user, operationId)).actions.map((a: any) => [
      a.dishId,
      a.quantity ?? `=${a.setQuantity}`,
      a.replaceCart,
      a.state,
    ]);
  const statuses = (turn: Turn) => turn.of("operation_status").map((data) => [data.status, data.replay]);
  const reply = (turn: Turn) => (turn.of("message_delta")[0]?.text ?? "") as string;
  const stored = async (user: User, conversationId = user.conversationId) =>
    (await fx.app.call("GET", `/api/chat/conversations/${conversationId}`, { headers: user.headers })).body.messages
      .filter((m: any) => m.role === "assistant")
      .at(-1).text as string;
  const allow = (user: User) =>
    fx.app.call("PATCH", "/api/profile", { headers: user.headers, body: { allergens: [] } });
  /** Proposes one call and keeps what the shop or the server answered for it. */
  const answers: any[] = [];
  const noted: Step = (request) => (answers.push(lastResponses(request)[0]), [{ text: "NONE" }]);
  const add = (args: Record<string, unknown>) => call("add_to_cart", args);

  // ------------------------------------------------------------------ frozen actions

  for (const [what, changed] of [
    ["quantity", { dishId: "D0002", quantity: 3 }],
    ["meaning of the quantity", { dishId: "D0002", setQuantity: 1 }],
    ["replacement of the cart", { dishId: "D0002", quantity: 1, replaceCart: true }],
  ] as const) {
    test(`a turn cannot change the ${what} of what it has attempted`, async () => {
      const user = await fx.user(PEANUT);
      const operationId = randomUUID();
      const message = "add 1 D0002";
      answers.length = 0;
      const first = await user.send(
        message,
        [add({ dishId: "D0002", quantity: 1 }), add(changed), noted],
        { operationId },
      );
      assert.equal(sent.length, 1, "the changed arguments were sent");
      assert.equal(answers[0].error.error, "ACTION_FROZEN", JSON.stringify(answers[0]));
      assert.deepEqual(await actions(user, operationId), [["D0002", 1, false, "REJECTED"]]);
      assert.deepEqual(statuses(first), [["REJECTED", false]], first.text);
      assert.equal(await stored(user), reply(first));

      // With the restriction gone, the changed arguments are still not the request's.
      await allow(user);
      const retry = await user.send(message, [add(changed), say("NONE")], { operationId });
      assert.deepEqual(statuses(retry), [["CONFLICT", true]], retry.text);
      assert.deepEqual(await cart(user), {});
      const same = await user.send(message, [add({ dishId: "D0002", quantity: 1 }), say("NONE")], { operationId });
      assert.deepEqual(statuses(same), [["COMPLETED", false]], same.text);
      assert.deepEqual(await cart(user), { D0002: 1 });
    });
  }

  test("another dish does not overwrite the attempted one", async () => {
    const user = await fx.user(PEANUT);
    const operationId = randomUUID();
    await user.send(
      "add 1 D0002 and 1 D0001",
      [add({ dishId: "D0002", quantity: 1 }), add({ dishId: "D0001", quantity: 1 }), say("NONE")],
      { operationId },
    );
    assert.deepEqual(await actions(user, operationId), [
      ["D0002", 1, false, "REJECTED"],
      ["D0001", 1, false, "OK"],
    ]);
    assert.deepEqual(await cart(user), { D0001: 1 });
  });

  // ------------------------------------------------------------------ replacing the cart

  async function holding() {
    const user = await fx.user();
    await user.send("add D0001", [add({ dishId: "D0001", quantity: 1 }), say("NONE")]);
    sent.length = 0;
    answers.length = 0;
    return user;
  }

  test("a refused addition cannot be retried as a replacement in the same turn", async () => {
    const user = await holding();
    const operationId = randomUUID();
    const turn = await user.send(
      "add D0007",
      [add({ dishId: "D0007", quantity: 1, replaceCart: false }), add({ dishId: "D0007", quantity: 1, replaceCart: true }), noted],
      { operationId },
    );
    assert.deepEqual(await cart(user), { D0001: 1 });
    assert.equal(sent.length, 1);
    assert.deepEqual(await actions(user, operationId), [["D0007", 1, false, "REJECTED"]]);
    assert.match(reply(turn), /DIFFERENT_RESTAURANT|another restaurant/i);
  });

  for (const message of ["add D0007", "add D0007 but don't replace my cart", "add D0007 and remove nothing"]) {
    test(`the model alone cannot discard the cart: "${message}"`, async () => {
      const user = await holding();
      const turn = await user.send(message, [add({ dishId: "D0007", quantity: 1, replaceCart: true }), noted]);
      assert.deepEqual(await cart(user), { D0001: 1 });
      assert.equal(answers[0].error.error, "CONFIRMATION_REQUIRED", JSON.stringify(answers[0]));
      assert.match(reply(turn), /proposed removal has not been applied/i);
    });
  }

  test("the user's words alone do not replace the cart either", async () => {
    const user = await holding();
    // D0007 is only known to the model if the message names it.
    await user.send("replace my cart with D0007", [
      add({ dishId: "D0007", quantity: 1, replaceCart: true }),
      say("NONE"),
    ]);
    assert.deepEqual(await cart(user), { D0001: 1 });
  });

  // ------------------------------------------------------------------ the open-ownership race

  /** Holds the next approval supersede: after the attempt is recorded, before it is dispatched. */
  function holdBeforeDispatch(t: TestContext) {
    const [reached, resume] = [gate(), gate()];
    const db = fx.database.db;
    const query = db.query.bind(db) as (...args: unknown[]) => Promise<unknown>;
    let held = false;
    t.mock.method(db, "query", async (...args: unknown[]) => {
      if (!held && /^UPDATE agent_approvals SET state = 'SUPERSEDED'/.test(String(args[0]))) {
        held = true;
        reached.open();
        await resume.opened;
      }
      return query(...args);
    });
    return { reached: reached.opened, resume: resume.open };
  }

  /** Holds the next tool call: after it is dispatched, before the shop is asked. */
  function holdAfterDispatch(lost: boolean) {
    const [reached, resume] = [gate(), gate()];
    fault = async (_name, real) => {
      fault = undefined;
      reached.open();
      await resume.opened;
      if (lost) throw new Error("connection lost");
      return real();
    };
    return { reached: reached.opened, resume: resume.open };
  }

  const batch =
    (...dishes: string[]): Step =>
    () =>
      dishes.map((dishId): Part => ({
        functionCall: { id: randomUUID(), name: "add_to_cart", args: { dishId, quantity: 1 } },
      }));

  const OUTCOMES = [
    { outcome: "APPLIED", status: "COMPLETED", profile: undefined, dishes: ["D0002"], lost: false, cart: { D0002: 1 } },
    { outcome: "PARTIAL", status: "PARTIAL", profile: PEANUT, dishes: ["D0001", "D0002"], lost: false, cart: { D0001: 1 } },
    { outcome: "REJECTED", status: "REJECTED", profile: PEANUT, dishes: ["D0002"], lost: false, cart: {} },
    { outcome: "UNKNOWN", status: "UNCERTAIN", profile: undefined, dishes: ["D0002"], lost: true, cart: {} },
  ] as const;

  for (const when of ["before", "after"] as const) {
    for (const expected of OUTCOMES) {
      test(`a request begun ${when} dispatch never takes over an attempt that ends ${expected.outcome}`, async (t) => {
        const user = await fx.user(expected.profile);
        const operationId = randomUUID();
        const message = `add ${expected.dishes.join(" and ")}`;
        const [asked, answer] = [gate(), gate()];
        const late: Step = async (request) => {
          asked.open();
          await answer.opened;
          return batch(...expected.dishes)(request) as Part[];
        };
        // A lost answer comes from the shop call itself, which the second hold stands in for.
        const lostAnswer = when === "before" && expected.lost;
        const held = when === "before" ? holdBeforeDispatch(t) : holdAfterDispatch(expected.lost);

        const to = await user.conversation();
        let first: Promise<Turn> | undefined;
        let second: Promise<Turn> | undefined;
        let owner: any;
        try {
          first = user.send(message, [batch(...expected.dishes)], { operationId });
          await within(held.reached, "the first request's hold");
          assert.equal((await ledger(user, operationId)).state, when === "before" ? "OPEN" : "DISPATCHED");
          // Scripted in the order the calls come: the second's, the first's last, the second's last.
          second = user.send(message, [late, say("NONE"), say("NONE")], { operationId, to });
          await within(asked.opened, "the second request's model call");
          if (lostAnswer) {
            fault = async () => {
              fault = undefined;
              throw new Error("connection lost");
            };
          }
          held.resume();
          const done = await first;
          assert.equal(done.of("error").length, 0, done.text);
          owner = await ledger(user, operationId);
          if (expected.profile) await allow(user);
        } finally {
          held.resume();
          answer.open();
        }
        const turn = await second!;

        assert.deepEqual(statuses(turn), [[expected.status, true]], turn.text);
        assert.equal(await stored(user, to), reply(turn));
        assert.deepEqual(await cart(user), expected.cart);
        assert.equal(sent.length, expected.dishes.length, "only the first request sends");
        const left = await ledger(user, operationId);
        for (const field of ["turn_token", "conversation_id", "plan_token", "state", "actions", "changes"]) {
          assert.deepEqual(left[field], owner[field], field);
        }
      });
    }
  }

  for (const [what, profile, status] of [
    ["refused", PEANUT, "REJECTED"],
    ["accepted", undefined, "COMPLETED"],
  ] as const) {
    test(`a request begun before the attempt was recorded is not let in once it is ${what}`, async () => {
      const user = await fx.user(profile);
      const operationId = randomUUID();
      const [asked, answer] = [gate(), gate()];
      const late: Step = async (request) => {
        asked.open();
        await answer.opened;
        return batch("D0002")(request) as Part[];
      };
      const to = await user.conversation();
      const second = user.send("add D0002", [late], { operationId, to });
      await within(asked.opened, "the second request's model call");
      try {
        await user.send("add D0002", [batch("D0002"), say("NONE"), say("NONE")], { operationId });
        if (profile) await allow(user);
      } finally {
        answer.open();
      }
      const turn = await second;
      assert.deepEqual(statuses(turn), [[status, true]], turn.text);
      assert.equal(sent.length, 1);
      assert.deepEqual(await cart(user), profile ? {} : { D0002: 1 });

      if (!profile) return;
      // One begun after it finished may try again.
      const next = await user.send("add D0002", [batch("D0002"), say("NONE")], { operationId });
      assert.deepEqual(statuses(next), [["COMPLETED", false]], next.text);
      assert.deepEqual(await cart(user), { D0002: 1 });
    });
  }
});
