import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { Db } from "../src/db/pool.js";
import { importDataset } from "../src/db/seed.js";
import { updateProfile } from "../src/services/profile.js";
import { fixtures, writeDataset } from "./fixtures.js";
import { connectThrough, serve, startDatabase } from "./helpers.js";

const generous = { windowMs: 60_000, limit: 10_000 };
const LIMITS = { evalToken: generous, mcp: generous, mcpFailedAuth: generous };
const MINUTE = 60_000;
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

describe("MCP place_order, track_order and cancel_order against PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof startDatabase>>;
  let app: Awaited<ReturnType<typeof serve>>;
  /** The server's clock stands still unless a test moves it. */
  let now: number;
  const settings = { now: () => new Date(now) };

  before(async () => {
    database = await startDatabase();
    const dataset = await writeDataset(fixtures());
    await importDataset(database.db, dataset.directory);
    await dataset.remove();
    app = await serve({ db: database.db, limits: LIMITS, settings });
  });
  beforeEach(() => {
    now = Date.now();
  });
  after(async () => {
    await app?.close();
    await database?.stop();
  });

  /** A new user connected through the official SDK client. */
  async function shopper(t: TestContext, server = app) {
    const body = { diet: "nonveg", allergens: [], city: "Bengaluru" };
    const token = (await app.call("POST", "/api/eval/token", { body })).body.token as string;
    const { rows } = await database.db.query("SELECT user_id FROM mcp_tokens ORDER BY created_at DESC LIMIT 1");
    const client = new Client({ name: "test", version: "1" });
    t.after(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${server.base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: result.isError ?? false, data: result.structuredContent as any };
    };
    const ok = async (name: string, args?: Record<string, unknown>) => {
      const { isError, data } = await call(name, args);
      assert.equal(isError, false, JSON.stringify(data));
      return data;
    };
    const refused = async (name: string, args: Record<string, unknown>, code: string) => {
      const { isError, data } = await call(name, args);
      assert.deepEqual([isError, data.error], [true, code], `${name} ${JSON.stringify(args)}`);
      return data;
    };
    const preview = async (dishId = "D0001", quantity = 1) => {
      await ok("add_to_cart", { dishId, setQuantity: quantity, replaceCart: true });
      return ok("preview_order");
    };
    const order = async () => ok("place_order", { confirmationId: (await preview()).confirmationId });
    return { id: rows[0].user_id as string, token, client, call, ok, refused, preview, order };
  }

  const count = async (table: "orders" | "order_items" | "order_status_events", userId: string) => {
    const from = table === "orders" ? "orders o" : `${table} x JOIN orders o ON o.id = x.order_id`;
    const { rows } = await database.db.query(`SELECT count(*)::int AS n FROM ${from} WHERE o.user_id = $1`, [userId]);
    return rows[0].n as number;
  };
  /** Everything about one user's orders and cart that these tools may write. */
  const state = async (userId: string) =>
    (
      await database.db.query(
        `SELECT (SELECT json_agg(o ORDER BY id) FROM orders o WHERE user_id = $1) AS orders,
                (SELECT json_agg(e ORDER BY e.order_id, e.status) FROM order_status_events e
                   JOIN orders o ON o.id = e.order_id WHERE o.user_id = $1) AS events,
                (SELECT json_agg(c ORDER BY id) FROM order_confirmations c WHERE user_id = $1) AS confirmations,
                (SELECT json_agg(i ORDER BY dish_id) FROM cart_items i WHERE user_id = $1) AS items`,
        [userId],
      )
    ).rows[0];
  const statuses = (order: any) => order.timeline.map((event: any) => event.status);

  test("a preview places nothing; place_order creates the previewed order and empties the cart", async (t) => {
    const user = await shopper(t);
    const preview = await user.preview("D0001", 2);
    assert.equal(await count("orders", user.id), 0);
    // There is no argument that claims a person approved.
    await user.refused("place_order", { confirmationId: preview.confirmationId, approved: true }, "INVALID_INPUT");

    const order = await user.ok("place_order", { confirmationId: preview.confirmationId });
    assert.deepEqual(Object.keys(order).sort(), [
      "address", "etaMinutes", "items", "orderId", "placedAt", "restaurant", "status", "timeline", "total",
    ]);
    assert.deepEqual(
      [order.status, order.total, order.etaMinutes, order.restaurant, order.items, statuses(order)],
      ["PLACED", 1000, preview.etaMinutes, preview.restaurant, preview.items, ["PLACED"]],
    );
    assert.ok(!JSON.stringify(order).includes(preview.confirmationId));
    assert.deepEqual((await user.ok("view_cart")).items, []);
    assert.equal(await count("orders", user.id), 1);
  });

  test("an expired or reused confirmation is refused", async (t) => {
    const user = await shopper(t);
    const first = await user.preview();
    now += 10 * MINUTE;
    await user.refused("place_order", { confirmationId: first.confirmationId }, "CONFIRMATION_EXPIRED");
    assert.equal(await count("orders", user.id), 0);

    const second = await user.preview();
    now += 10 * MINUTE - 1;
    const order = await user.ok("place_order", { confirmationId: second.confirmationId });
    const unchanged = await state(user.id);
    const replay = await user.refused("place_order", { confirmationId: second.confirmationId }, "CONFIRMATION_USED");
    assert.equal(replay.orderId, order.orderId);
    assert.deepEqual(await state(user.id), unchanged);
  });

  test("a lost placement response is recovered by retrying, without a second order", async (t) => {
    const secret = "password=hunter2 postgresql://u:pw@db/app";
    let armed = false;
    /** Orders already committed at each injected failure, seen from another connection. */
    const committed: number[] = [];
    let userId = "";
    const db = {
      query: (text: string, values?: unknown[]) => database.db.query(text, values),
      connect: connectThrough(database.db, (client) => ({
        async query(text: string, values?: unknown[]) {
          // The first read of the new order, after the placement transaction.
          if (armed && text.includes("SELECT id, restaurant_id, restaurant_name")) {
            armed = false;
            committed.push(await count("orders", userId));
            throw new Error(secret);
          }
          return client.query(text, values);
        },
      })),
    } as unknown as Db;
    const server = await serve({ db, limits: LIMITS, settings });
    t.after(() => server.close());
    const user = await shopper(t, server);
    userId = user.id;
    const { confirmationId } = await user.preview();
    const logged = t.mock.method(console, "error", () => {});

    armed = true;
    const lost = await user.call("place_order", { confirmationId });
    assert.deepEqual(lost, { isError: true, data: { error: "INTERNAL_ERROR" } });
    assert.deepEqual(committed, [1]);
    assert.deepEqual(
      logged.mock.calls.map((call) => call.arguments),
      [["MCP tool failed:", "Unexpected error"]],
    );

    const placed = await state(user.id);
    assert.equal(placed.items, null);
    assert.equal(placed.confirmations.length, 1);
    assert.ok(placed.confirmations[0].consumed_at);

    const retry = await user.refused("place_order", { confirmationId }, "CONFIRMATION_USED");
    assert.deepEqual(retry, { error: "CONFIRMATION_USED", orderId: placed.orders[0].id });
    assert.equal((await user.ok("track_order", { orderId: retry.orderId })).orderId, retry.orderId);
    assert.deepEqual((await user.ok("view_cart")).items, []);
    assert.deepEqual(
      [await count("orders", user.id), await count("order_items", user.id), await count("order_status_events", user.id)],
      [1, 1, 1],
    );
    assert.deepEqual(await state(user.id), placed);
  });

  test("a change to the cart, profile, price or ETA since the preview is refused without an order", async (t) => {
    const user = await shopper(t);
    const sql = (text: string) => database.db.query(text);
    for (const [change, apply, undo] of [
      ["cart", () => user.ok("add_to_cart", { dishId: "D0001", quantity: 1 }), undefined],
      ["profile", () => updateProfile(database.db, user.id, { fullName: "Renamed" }), undefined],
      ["price", () => sql("UPDATE dishes SET price_paise = 50001 WHERE id = 'D0001'"),
        () => sql("UPDATE dishes SET price_paise = 50000 WHERE id = 'D0001'")],
      ["ETA", () => sql("UPDATE dishes SET prep_minutes = 11 WHERE id = 'D0001'"),
        () => sql("UPDATE dishes SET prep_minutes = 10 WHERE id = 'D0001'")],
    ] as const) {
      const { confirmationId } = await user.preview();
      await apply();
      try {
        const unchanged = await state(user.id);
        await user.refused("place_order", { confirmationId }, "CONFIRMATION_STALE");
        assert.deepEqual(await state(user.id), unchanged, change);
      } finally {
        await undo?.();
      }
    }
    assert.equal(await count("orders", user.id), 0);
  });

  test("a restaurant that closes after the preview takes no order", async (t) => {
    const user = await shopper(t);
    const { confirmationId } = await user.preview("D0007");
    await database.db.query("UPDATE restaurants SET is_open = false WHERE id = 'R002'");
    t.after(() => database.db.query("UPDATE restaurants SET is_open = true WHERE id = 'R002'"));
    await user.refused("place_order", { confirmationId }, "RESTAURANT_CLOSED");
    assert.equal(await count("orders", user.id), 0);
  });

  test("another user's confirmation and orders look as if they do not exist", async (t) => {
    const alice = await shopper(t);
    const bob = await shopper(t);
    const preview = await alice.preview();
    await bob.preview();
    const bobs = await state(bob.id);
    const alices = await state(alice.id);
    await bob.refused("place_order", { confirmationId: preview.confirmationId }, "NOT_FOUND");
    await bob.refused("place_order", { confirmationId: preview.confirmationId, userId: alice.id }, "INVALID_INPUT");
    assert.deepEqual([await state(alice.id), await state(bob.id)], [alices, bobs]);

    const order = await alice.ok("place_order", { confirmationId: preview.confirmationId });
    const placed = await state(alice.id);
    // Bob learns nothing from a used confirmation either, and cannot advance or cancel the order.
    await bob.refused("place_order", { confirmationId: preview.confirmationId }, "NOT_FOUND");
    now += 24 * 60 * MINUTE;
    for (const name of ["track_order", "cancel_order"]) {
      const data = await bob.refused(name, { orderId: order.orderId }, "NOT_FOUND");
      assert.deepEqual(data, { error: "NOT_FOUND" });
    }
    assert.deepEqual(await state(alice.id), placed);
  });

  test("concurrent placement of one confirmation, or of two for one cart, creates one order", async (t) => {
    for (const previews of [1, 2]) {
      const user = await shopper(t);
      const ids = [(await user.preview()).confirmationId];
      if (previews === 2) ids.push((await user.ok("preview_order")).confirmationId);
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => user.call("place_order", { confirmationId: ids[i % ids.length] })),
      );
      assert.equal(results.filter((result) => !result.isError).length, 1, JSON.stringify(results));
      for (const { isError, data } of results) {
        if (isError) assert.ok(["CONFIRMATION_USED", "CONFIRMATION_STALE"].includes(data.error), data.error);
      }
      assert.deepEqual(
        [await count("orders", user.id), await count("order_items", user.id), await count("order_status_events", user.id)],
        [1, 1, 1],
      );
    }
  });

  test("tracking follows the simulated timeline at the speed saved with the order", async (t) => {
    const fast = await serve({ db: database.db, limits: LIMITS, settings: { ...settings, simulationSpeed: 10 } });
    t.after(() => fast.close());
    for (const [server, other, speed] of [[app, fast, 1], [fast, app, 10]] as const) {
      now = Date.now();
      const user = await shopper(t, server);
      const placed = await user.order();
      const start = now;
      const stepMs = (placed.etaMinutes * MINUTE) / 4 / speed;
      // Read through the server configured with the other speed.
      const reader = await shopper(t, other);
      await database.db.query("UPDATE mcp_tokens SET user_id = $1 WHERE user_id = $2", [user.id, reader.id]);

      const reached = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
      for (let step = 1; step < reached.length; step++) {
        now = start + Math.round(step * stepMs) - 1;
        assert.equal((await reader.ok("track_order", { orderId: placed.orderId })).status, reached[step - 1]);
        now += 1;
        const order = await reader.ok("track_order", { orderId: placed.orderId });
        assert.deepEqual([order.status, statuses(order)], [reached[step], reached.slice(0, step + 1)]);
        assert.equal(Date.parse(order.timeline[step].at), start + Math.round(step * stepMs));
        assert.equal(order.etaMinutes, placed.etaMinutes);
      }
      const unchanged = await state(user.id);
      now += 24 * 60 * MINUTE;
      await reader.ok("track_order", { orderId: placed.orderId });
      assert.deepEqual(await state(user.id), unchanged);
    }
  });

  test("cancellation works before dispatch, once, and stops the timeline", async (t) => {
    const user = await shopper(t);
    // Steps into the lifecycle: PLACED, ACCEPTED, and the last instant of PREPARING.
    for (const [steps, offset] of [[0, 0], [1, 0], [3, -1]] as const) {
      now = Date.now();
      const placed = await user.order();
      now += (steps * placed.etaMinutes * MINUTE) / 4 + offset;
      const cancelled = await user.ok("cancel_order", { orderId: placed.orderId });
      assert.equal(cancelled.status, "CANCELLED");
      assert.equal(statuses(cancelled).at(-1), "CANCELLED");

      const unchanged = await state(user.id);
      now += 24 * 60 * MINUTE;
      assert.deepEqual(await user.ok("cancel_order", { orderId: placed.orderId }), cancelled);
      assert.deepEqual(await user.ok("track_order", { orderId: placed.orderId }), cancelled);
      assert.deepEqual(await state(user.id), unchanged);
    }
  });

  test("concurrent cancellations record one event", async (t) => {
    const user = await shopper(t);
    const { orderId } = await user.order();
    const results = await Promise.all(Array.from({ length: 6 }, () => user.ok("cancel_order", { orderId })));
    for (const result of results) assert.deepEqual(result, results[0]);
    assert.deepEqual(statuses(results[0]), ["PLACED", "CANCELLED"]);
    assert.equal(await count("order_status_events", user.id), 2);
  });

  test("cancellation is refused from dispatch on, and the due steps are still recorded", async (t) => {
    const user = await shopper(t);
    for (const [steps, status] of [[3, "OUT_FOR_DELIVERY"], [4, "DELIVERED"]] as const) {
      now = Date.now();
      const placed = await user.order();
      now += (steps * placed.etaMinutes * MINUTE) / 4;
      const refusal = await user.refused("cancel_order", { orderId: placed.orderId }, "NOT_CANCELLABLE");
      assert.deepEqual(refusal, { error: "NOT_CANCELLABLE", status });
      const { rows } = await database.db.query("SELECT status FROM orders WHERE id = $1", [placed.orderId]);
      assert.equal(rows[0].status, status);
      assert.ok(!statuses(await user.ok("track_order", { orderId: placed.orderId })).includes("CANCELLED"));
    }
  });

  test("invalid, unknown and identity arguments are refused by schema and server, writing nothing", async (t) => {
    const user = await shopper(t);
    const { orderId } = await user.order();
    const { confirmationId } = await user.preview();
    const unchanged = await state(user.id);
    const { tools } = await user.client.listTools();
    const validator = new AjvJsonSchemaValidator();

    for (const [name, key, valid] of [
      ["place_order", "confirmationId", confirmationId],
      ["track_order", "orderId", orderId],
      ["cancel_order", "orderId", orderId],
    ] as const) {
      const schema = validator.getValidator(tools.find((tool) => tool.name === name)!.inputSchema as any);
      const good = `"${key}":"${valid}"`;
      assert.equal(schema(JSON.parse(`{${good}}`)).valid, true);
      const send = async (args: string) => {
        const { body } = await app.call("POST", "/mcp", {
          body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`,
          headers: { authorization: `Bearer ${user.token}`, accept: "application/json, text/event-stream" },
        });
        return body.result.structuredContent;
      };

      for (const args of [
        "{}",
        ...["1", "null", '""', '"  "', `"${"x".repeat(65)}"`, '"a\\u0000b"', `["${valid}"]`, `{"id":"${valid}"}`].map(
          (value) => `{"${key}":${value}}`,
        ),
        `{${good},"userId":"${user.id}"}`,
        `{${good},"user_id":"${user.id}"}`,
        `{${good},"approved":true}`,
        `{${good},"extra":{"nested":{}}}`,
        `{${good},"__proto__":{}}`,
        `{${good},"extra":{"__proto__":{}}}`,
        `{"${key}":{"__proto__":"${valid}"}}`,
        `{"__proto__":{${good}}}`,
        `{${good},"constructor":1}`,
      ]) {
        // JSON.parse keeps `__proto__` as an own key, so the published schema sees what the server does.
        assert.equal(schema(JSON.parse(args)).valid, false, `schema: ${name} ${args}`);
        assert.equal((await send(args)).error, "INVALID_INPUT", `server: ${name} ${args}`);
      }
      // Well-formed strings that name nothing.
      for (const id of ["not-a-uuid", UNKNOWN_ID, "'; DROP TABLE orders;--"]) {
        assert.deepEqual(await send(JSON.stringify({ [key]: id })), { error: "NOT_FOUND" }, `${name} ${id}`);
      }
    }
    assert.deepEqual(await state(user.id), unchanged);
  });

  test("without a valid bearer token no order tool runs", async (t) => {
    const user = await shopper(t);
    const { orderId } = await user.order();
    const { confirmationId } = await user.preview();
    const unchanged = await state(user.id);
    for (const [name, args] of [
      ["place_order", { confirmationId }],
      ["track_order", { orderId }],
      ["cancel_order", { orderId }],
    ] as const) {
      for (const headers of [{}, { authorization: "Bearer tg_mcp_unknown" }] as Record<string, string>[]) {
        const response = await app.call("POST", "/mcp", {
          body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
          headers: { accept: "application/json, text/event-stream", ...headers },
        });
        assert.equal(response.status, 401, name);
      }
    }
    assert.deepEqual(await state(user.id), unchanged);
  });
});
