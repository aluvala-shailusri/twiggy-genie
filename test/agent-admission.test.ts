/**
 * SEC-01: no chat message discards a cart; it is only proposed, whatever the wording.
 * SEC-02: a request is admitted to an operation in one step, and what it was told then stands.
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
let sent = 0;
const wrapTools = (open: OpenTools): OpenTools => async (...opening) => {
  const session = await open(...opening);
  return {
    ...session,
    call(name, args) {
      if (name === "add_to_cart") sent++;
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

describe("cart replacement consent and operation admission", () => {
  let fx: Awaited<ReturnType<typeof agentFixture>>;
  before(async () => {
    fx = await agentFixture({ wrapTools });
  });
  afterEach(() => {
    const unused = fx.model.script.length;
    fx.model.script.length = 0;
    fault = undefined;
    sent = 0;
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
  const statuses = (turn: Turn) => turn.of("operation_status").map((data) => [data.status, data.replay]);
  const reply = (turn: Turn) => (turn.of("message_delta")[0]?.text ?? "") as string;
  const stored = async (user: User, conversationId: string) =>
    (await fx.app.call("GET", `/api/chat/conversations/${conversationId}`, { headers: user.headers })).body.messages
      .filter((m: any) => m.role === "assistant")
      .at(-1).text as string;

  // ------------------------------------------------------------------ SEC-01

  /** A cart of one D0001, in a conversation where D0007 has been searched up. */
  async function holding() {
    const user = await fx.user();
    await user.send("add D0001", [call("add_to_cart", { dishId: "D0001", quantity: 1 }), say("NONE")]);
    await user.send("show me places", [call("search_restaurants"), say("NONE")]);
    sent = 0;
    return user;
  }

  async function proposeReplacement(message: string) {
    const user = await holding();
    let answer: any;
    const turn = await user.send(message, [
      call("add_to_cart", { dishId: "D0007", quantity: 1, replaceCart: true }),
      (request) => ((answer = lastResponses(request)[0]), [{ text: "NONE" }]),
    ]);
    return { user, turn, answer };
  }

  for (const message of [
    "Should I replace my cart?",
    "Don't replace my cart.",
    "Replace the paneer with tofu.",
    "What happens if I replace my cart?",
  ]) {
    test(`"${message}" does not replace the cart`, async () => {
      const { user, turn, answer } = await proposeReplacement(message);
      assert.deepEqual(await cart(user), { D0001: 1 });
      assert.equal(answer.error.error, "CONFIRMATION_REQUIRED", JSON.stringify(answer));
      assert.match(reply(turn), /proposed removal has not been applied.*press Confirm/i);
      assert.equal(await stored(user, user.conversationId), reply(turn));
    });
  }

  for (const message of ["Replace my cart with D0007.", "Clear my cart and add D0007."]) {
    test(`"${message}" also only proposes the replacement`, async () => {
      const { user, turn } = await proposeReplacement(message);
      assert.deepEqual(await cart(user), { D0001: 1 }, turn.text);
      assert.equal(turn.of("cart_replacement_confirmation_required").length, 1, turn.text);
    });
  }

  // ------------------------------------------------------------------ SEC-02

  /** Holds the first matching pool query: before it runs, or once it has answered. */
  function holdQueries(t: TestContext) {
    const db = fx.database.db;
    const query = db.query.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const holds: { pattern: RegExp; when: "before" | "after"; reached: () => void; resume: Promise<void> }[] = [];
    t.mock.method(db, "query", async (...args: unknown[]) => {
      const index = holds.findIndex((hold) => hold.pattern.test(String(args[0])));
      if (index < 0) return query(...args);
      const [hold] = holds.splice(index, 1);
      if (hold!.when === "before") {
        hold!.reached();
        await hold!.resume;
        return query(...args);
      }
      const result = await query(...args);
      hold!.reached();
      await hold!.resume;
      return result;
    });
    return (pattern: RegExp, when: "before" | "after") => {
      const [reached, resume] = [gate(), gate()];
      holds.push({ pattern, when, reached: reached.open, resume: resume.opened });
      return { reached: reached.opened, resume: resume.open };
    };
  }

  const batch =
    (dishes: readonly string[]): Step =>
    () =>
      dishes.map((dishId): Part => ({
        functionCall: { id: randomUUID(), name: "add_to_cart", args: { dishId, quantity: 1 } },
      }));

  type HoldAt = "record" | "dispatch" | "answer" | "reply";
  const WINDOWS = [
    { at: "OPEN", hold: "record", column: "OPEN", profile: PEANUT, dishes: ["D0002"], status: "REJECTED", cart: {} },
    { at: "DISPATCHED", hold: "dispatch", column: "DISPATCHED", profile: PEANUT, dishes: ["D0002"], status: "REJECTED", cart: {} },
    { at: "APPLIED", hold: "answer", column: "APPLIED", profile: undefined, dishes: ["D0002"], status: "COMPLETED", cart: { D0002: 1 } },
    { at: "PARTIAL", hold: "reply", column: "APPLIED", profile: PEANUT, dishes: ["D0001", "D0002"], status: "PARTIAL", cart: { D0001: 1 } },
    { at: "REJECTED", hold: "reply", column: "REJECTED", profile: PEANUT, dishes: ["D0002"], status: "REJECTED", cart: {} },
    { at: "UNKNOWN", hold: "reply", column: "UNKNOWN", profile: undefined, dishes: ["D0002"], status: "UNCERTAIN", cart: {} },
  ] as const;

  for (const window of WINDOWS) {
    test(`admitted while the owner is ${window.at}, observed after it finished: never dispatches`, async (t) => {
      const hold = holdQueries(t);
      const user = await fx.user(window.profile);
      const operationId = randomUUID();
      const message = `add ${window.dishes.join(" and ")}`;
      const to = await user.conversation();

      // Where the first request stops, so that the ledger shows the wanted state.
      const at = window.hold as HoldAt;
      const owner = { reached: gate(), resume: gate() };
      let finalStep: Step = say("NONE");
      if (at === "record") {
        const held = hold(/^UPDATE agent_approvals SET state = 'SUPERSEDED'/, "before");
        void held.reached.then(owner.reached.open);
        void owner.resume.opened.then(held.resume);
      } else if (at === "reply") {
        finalStep = async () => {
          owner.reached.open();
          await owner.resume.opened;
          return [{ text: "NONE" }];
        };
        if (window.at === "UNKNOWN") {
          fault = async () => {
            fault = undefined;
            throw new Error("connection lost");
          };
        }
      } else {
        fault = async (_name, real) => {
          fault = undefined;
          const answered = at === "answer" ? await real() : undefined;
          owner.reached.open();
          await owner.resume.opened;
          return answered ?? real();
        };
      }

      let first: Promise<Turn> | undefined;
      let second: Promise<Turn> | undefined;
      let release = () => {};
      let left: any;
      try {
        first = user.send(message, [batch(window.dishes), finalStep], { operationId });
        await within(owner.reached.opened, "the first request's hold");
        assert.equal((await ledger(user, operationId)).state, window.column);

        const registered = hold(/INSERT INTO agent_operations/, "after");
        release = registered.resume;
        // A replay's proposals are answered and its final code asked for.
        second = user.send(message, [], { operationId, to });
        fx.model.script.push(batch(window.dishes), say("NONE"));
        await within(registered.reached, "the second request's registration");

        owner.resume.open();
        const done = await within(first, "the first request");
        assert.equal(done.of("error").length, 0, done.text);
        left = await ledger(user, operationId);
        // The user lifts the restriction before the second request goes on.
        await fx.app.call("PATCH", "/api/profile", { headers: user.headers, body: { allergens: [] } });
      } finally {
        owner.resume.open();
        release();
      }
      const turn = await second!;

      assert.deepEqual(statuses(turn), [[window.status, true]], turn.text);
      assert.equal(await stored(user, to), reply(turn));
      assert.deepEqual(await cart(user), window.cart);
      assert.equal(sent, window.dishes.length, "only the first request sends");
      const now = await ledger(user, operationId);
      for (const field of ["turn_token", "conversation_id", "plan_token", "state", "actions", "changes"]) {
        assert.deepEqual(now[field], left[field], field);
      }

      // A request begun after a terminal refusal is a new retry; after anything else it is a replay.
      const later = await user.send(message, [batch(window.dishes), say("NONE")], { operationId });
      if (window.status === "REJECTED") {
        assert.deepEqual(statuses(later), [["COMPLETED", false]], later.text);
        assert.deepEqual(await cart(user), { D0002: 1 });
      } else {
        assert.deepEqual(statuses(later), [[window.status, true]], later.text);
        assert.deepEqual(await cart(user), window.cart);
      }
    });
  }

  test("an owner that claims the operation while admission waits for the row counts as running", async () => {
    const { openOperation } = await import("../src/agent/operations.js");
    const user = await fx.user();
    const db = fx.database.db;
    const operationId = randomUUID();
    const ownerToken = randomUUID();
    await openOperation(db, user.id, operationId, randomUUID(), "hash");

    const holder = await db.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM agent_operations WHERE operation_id = $1 FOR UPDATE", [operationId]);
      const admission = openOperation(db, user.id, operationId, randomUUID(), "hash");
      await within(
        (async () => {
          const waiting = "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO agent_operations%'";
          while (!(await db.query(waiting)).rows.length) await new Promise((resolve) => setTimeout(resolve, 20));
        })(),
        "the admission to wait",
      );
      // Claimed and recorded only now, after the waiting statement began.
      await db.query(
        "UPDATE agent_conversations SET turn_token = $2, turn_expires_at = now() + interval '1 minute' WHERE id = $1",
        [user.conversationId, ownerToken],
      );
      await holder.query("UPDATE agent_operations SET conversation_id = $2, turn_token = $3 WHERE operation_id = $1", [
        operationId,
        user.conversationId,
        ownerToken,
      ]);
      await holder.query("COMMIT");
      const seen = await admission;
      assert.equal(seen.turnToken, ownerToken);
      assert.equal(seen.running, true);
    } finally {
      holder.release();
    }
  });
});
