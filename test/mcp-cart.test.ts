import assert from "node:assert/strict";
import { after, before, describe, test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { Db } from "../src/db/pool.js";
import { importDataset } from "../src/db/seed.js";
import { searchRestaurants } from "../src/services/catalog.js";
import { placeOrder } from "../src/services/orders.js";
import { commerce } from "../src/services/policy.js";
import { fixtures, writeDataset } from "./fixtures.js";
import { connectThrough, serve, startDatabase } from "./helpers.js";

const generous = { windowMs: 60_000, limit: 10_000 };
const LIMITS = { evalToken: generous, mcp: generous, mcpFailedAuth: generous };
const STRICTER = { diet: "veg", allergens: ["soy"], maxTotal: 1500 };

describe("MCP add_to_cart and preview_order against PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof startDatabase>>;
  let app: Awaited<ReturnType<typeof serve>>;

  before(async () => {
    database = await startDatabase();
    const dataset = await writeDataset(fixtures());
    await importDataset(database.db, dataset.directory);
    await dataset.remove();
    app = await serve({ db: database.db, limits: LIMITS });
  });
  after(async () => {
    await app?.close();
    await database?.stop();
  });

  /** A new user connected through the official SDK client. */
  async function shopper(t: TestContext, profile: Record<string, unknown> = {}, server = app) {
    const body = { diet: "nonveg", allergens: [], city: "Bengaluru", ...profile };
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
    return { id: rows[0].user_id as string, token, client, call, ok, refused };
  }

  /** A tools/call written as raw JSON, so that keys such as `__proto__` reach the server. */
  async function rawCall(token: string, name: string, args: string) {
    const { status, body } = await app.call("POST", "/mcp", {
      body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`,
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
    });
    assert.equal(status, 200);
    return body.result as { isError?: boolean; structuredContent: any };
  }

  const quantities = (cart: any) => cart.items.map((item: any) => [item.dishId, item.quantity]);
  /** Everything either tool may write. */
  const state = async () =>
    (
      await database.db.query(
        "SELECT (SELECT json_agg(c ORDER BY user_id) FROM carts c) AS carts, " +
          "(SELECT json_agg(i ORDER BY user_id, dish_id) FROM cart_items i) AS items, " +
          "(SELECT count(*) FROM order_confirmations) AS confirmations, (SELECT count(*) FROM orders) AS orders",
      )
    ).rows[0];

  test("quantity adds, setQuantity replaces and 0 removes; a repeated setQuantity changes nothing", async (t) => {
    const user = await shopper(t);
    assert.deepEqual(quantities(await user.ok("add_to_cart", { dishId: "D0001", quantity: 2 })), [["D0001", 2]]);
    // Not idempotent: the same call again adds again.
    assert.deepEqual(quantities(await user.ok("add_to_cart", { dishId: "D0001", quantity: 2 })), [["D0001", 4]]);
    const set = await user.ok("add_to_cart", { dishId: " D0001 ", setQuantity: 3 });
    assert.deepEqual([quantities(set), set.total], [[["D0001", 3]], 1500]);
    const unchanged = await state();
    assert.deepEqual(await user.ok("add_to_cart", { dishId: "D0001", setQuantity: 3 }), set);
    assert.deepEqual(await state(), unchanged);
    const empty = await user.ok("add_to_cart", { dishId: "D0001", setQuantity: 0 });
    assert.deepEqual([empty.items, empty.restaurant, empty.total], [[], null, 0]);
  });

  test("concurrent additions by one user are all counted and the line limit holds", async (t) => {
    const user = await shopper(t);
    await Promise.all(Array.from({ length: 8 }, () => user.ok("add_to_cart", { dishId: "D0005", quantity: 1 })));
    assert.deepEqual(quantities(await user.ok("view_cart")), [["D0005", 8]]);
    await user.refused("add_to_cart", { dishId: "D0005", quantity: 43 }, "INVALID_QUANTITY");
    assert.deepEqual(quantities(await user.ok("view_cart")), [["D0005", 8]]);
  });

  test("unknown, closed and undeliverable dishes are refused, and one cart holds one restaurant", async (t) => {
    const user = await shopper(t);
    await user.ok("add_to_cart", { dishId: "D0001", quantity: 1 });
    const unchanged = await state();
    await user.refused("add_to_cart", { dishId: "D9999", quantity: 1 }, "NOT_FOUND");
    await user.refused("add_to_cart", { dishId: "R001", quantity: 1 }, "NOT_FOUND");
    await user.refused("add_to_cart", { dishId: "D0008", quantity: 1, replaceCart: true }, "RESTAURANT_CLOSED");
    await user.refused("add_to_cart", { dishId: "D0009", quantity: 1, replaceCart: true }, "NOT_DELIVERABLE");
    await user.refused("add_to_cart", { dishId: "D0007", quantity: 1 }, "DIFFERENT_RESTAURANT");
    // The restaurant follows from the dish; a caller cannot state one.
    await user.refused("add_to_cart", { dishId: "D0007", restaurantId: "R001", quantity: 1 }, "INVALID_INPUT");
    assert.deepEqual(await state(), unchanged);
    const switched = await user.ok("add_to_cart", { dishId: "D0007", quantity: 1, replaceCart: true });
    assert.deepEqual([quantities(switched), switched.restaurant.id], [[["D0007", 1]], "R002"]);
  });

  test("profile and requested diet, allergen and budget limits are enforced", async (t) => {
    const user = await shopper(t, { diet: "veg", allergens: ["peanut"], budget: 600 });
    await user.refused("add_to_cart", { dishId: "D0002", quantity: 1 }, "ALLERGEN_BLOCKED");
    await user.refused("add_to_cart", { dishId: "D0006", quantity: 1 }, "ALLERGEN_BLOCKED");
    await user.refused("add_to_cart", { dishId: "D0004", quantity: 1 }, "DIET_BLOCKED");
    await user.refused("add_to_cart", { dishId: "D0001", quantity: 2 }, "BUDGET_EXCEEDED");
    // A looser request changes nothing and is reported as ignored.
    const looser = await user.refused(
      "add_to_cart",
      { dishId: "D0004", quantity: 1, restrictions: { diet: "nonveg", maxTotal: 5000 } },
      "DIET_BLOCKED",
    );
    assert.deepEqual(looser.ignoredRestrictions.map((entry: any) => entry.field), ["diet", "maxTotal"]);

    // A stricter request is saved even though the addition is refused, and preview keeps applying it.
    await user.ok("add_to_cart", { dishId: "D0005", quantity: 1 });
    await user.refused("add_to_cart", { dishId: "D0007", quantity: 1, restrictions: { allergens: [" SOY "] } }, "ALLERGEN_BLOCKED");
    assert.deepEqual((await user.ok("view_cart")).effectiveRestrictions.allergens, ["peanut", "soy"]);
    await user.ok("preview_order");
    await user.refused("preview_order", { restrictions: { maxTotal: 0.5 } }, "BUDGET_EXCEEDED");
    await user.refused("preview_order", {}, "BUDGET_EXCEEDED");
  });

  test("each token changes and previews only its own cart", async (t) => {
    const alice = await shopper(t);
    const bob = await shopper(t);
    await bob.ok("add_to_cart", { dishId: "D0007", quantity: 1 });
    const bobs = await bob.ok("view_cart");
    await alice.refused("preview_order", {}, "EMPTY_CART");
    await alice.refused("add_to_cart", { dishId: "D0007", quantity: 1, userId: bob.id }, "INVALID_INPUT");
    await alice.refused("preview_order", { userId: bob.id }, "INVALID_INPUT");
    await alice.ok("add_to_cart", { dishId: "D0001", quantity: 1 });
    await alice.ok("add_to_cart", { dishId: "D0007", setQuantity: 0 });
    const preview = await alice.ok("preview_order");
    assert.deepEqual(quantities(preview), [["D0001", 1]]);
    assert.deepEqual(await bob.ok("view_cart"), bobs);
    await assert.rejects(placeOrder(commerce(database.db), bob.id, { confirmationId: preview.confirmationId }), { code: "NOT_FOUND" });
  });

  test("invalid arguments, including prototype keys at any depth, write nothing", async (t) => {
    const user = await shopper(t);
    await user.ok("add_to_cart", { dishId: "D0001", quantity: 1 });
    const unchanged = await state();
    const add = '"dishId":"D0001","quantity":1';
    for (const [name, args] of [
      ["add_to_cart", `{${add},"__proto__":{}}`],
      ["add_to_cart", `{${add},"constructor":1}`],
      ["add_to_cart", `{${add},"restrictions":{"__proto__":{"diet":"veg"}}}`],
      ["add_to_cart", `{${add},"restrictions":{"diet":"veg","userId":"x"}}`],
      ["add_to_cart", '{"__proto__":{"dishId":"D0001","quantity":1}}'],
      ["preview_order", '{"__proto__":1}'],
      ["preview_order", '{"restrictions":{"__proto__":null}}'],
      ["preview_order", '{"prototype":1}'],
      ["preview_order", '{"confirmationId":"x"}'],
      ["preview_order", "[]"],
      ["add_to_cart", "null"],
    ] as const) {
      const response = await app.call("POST", "/mcp", {
        body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`,
        headers: { authorization: `Bearer ${user.token}`, accept: "application/json, text/event-stream" },
      });
      // Arguments that are not an object are refused by the protocol layer.
      const code = response.body.result?.structuredContent.error ?? response.body.error.code;
      assert.ok(code === "INVALID_INPUT" || code === -32602, `${name} ${args}: ${response.text}`);
    }
    assert.deepEqual(await state(), unchanged);
  });

  test("published schemas accept and reject the same arguments as the server", async (t) => {
    const user = await shopper(t);
    const { tools } = await user.client.listTools();
    const validator = new AjvJsonSchemaValidator();
    const validators = new Map(tools.map((tool) => [tool.name, validator.getValidator(tool.inputSchema as any)]));
    const add = (args: Record<string, unknown>, accepted: boolean) => ["add_to_cart", args, accepted] as const;
    const line = (over: Record<string, unknown>, accepted: boolean) => add({ dishId: "D0005", quantity: 1, ...over }, accepted);
    const set = (value: unknown, accepted: boolean) => add({ dishId: "D0005", setQuantity: value }, accepted);
    const preview = (args: Record<string, unknown>, accepted: boolean) => ["preview_order", args, accepted] as const;

    for (const [name, args, accepted] of [
      line({}, true),
      add({ dishId: "D0005", quantity: 50 }, true),
      add({ quantity: 1 }, false),
      add({ dishId: "D0005" }, false),
      line({ setQuantity: 1 }, false),
      ...[0, -1, 51, 1.5, "1", null].map((quantity) => line({ quantity }, false)),
      set(0, true),
      set(50, true),
      ...[-1, 51, 1.5, "1", null].map((value) => set(value, false)),
      line({ dishId: "  D0005 " }, true),
      ...["", "  ", "x".repeat(21), "D\u00005", 5].map((dishId) => line({ dishId }, false)),
      line({ replaceCart: true }, true),
      line({ replaceCart: "true" }, false),
      line({ userId: "someone" }, false),
      line({ restrictions: {} }, true),
      line({ restrictions: null }, false),
      line({ restrictions: { extra: 1 } }, false),
      line({ restrictions: { diet: "vegan" } }, false),
      line({ restrictions: { allergens: [] } }, true),
      line({ restrictions: { allergens: ["peanut", " Tree_Nut ", "\tSHELLFISH\n"] } }, true),
      ...["fish", "pea nut", "", "peanuts", 1].map((name) => line({ restrictions: { allergens: [name] } }, false)),
      line({ restrictions: { allergens: Array(51).fill("soy") } }, false),
      line({ restrictions: { maxTotal: 100000 } }, true),
      ...[0, -1, 0.001, 100000.01, "10"].map((maxTotal) => line({ restrictions: { maxTotal } }, false)),
      preview({}, true),
      preview({ restrictions: { diet: "veg", allergens: ["egg"], maxTotal: 99999.99 } }, true),
      preview({ restrictions: { allergens: "egg" } }, false),
      preview({ userId: "someone" }, false),
    ]) {
      // Each case starts from an empty cart without restrictions, apart from one line to preview.
      await database.db.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
      await database.db.query("DELETE FROM carts WHERE user_id = $1", [user.id]);
      if (name === "preview_order") await user.ok("add_to_cart", { dishId: "D0005", quantity: 1 });
      const label = `${name} ${JSON.stringify(args)}`;
      assert.equal(validators.get(name)!(args).valid, accepted, `schema: ${label}`);
      const result = await rawCall(user.token, name, JSON.stringify(args));
      // Valid arguments may still be refused by policy; invalid ones are always INVALID_INPUT.
      assert.equal(result.structuredContent.error === "INVALID_INPUT", !accepted, `server: ${label}`);
    }
  });

  test("preview reprices the cart, stores a ten-minute confirmation and places no order", async (t) => {
    const user = await shopper(t);
    await user.ok("add_to_cart", { dishId: "D0001", quantity: 2 });
    await user.ok("add_to_cart", { dishId: "D0005", quantity: 3 });
    await database.db.query("UPDATE dishes SET price_paise = 50050 WHERE id = 'D0001'");
    t.after(() => database.db.query("UPDATE dishes SET price_paise = 50000 WHERE id = 'D0001'"));
    const { orders } = await state();
    const start = Date.now();
    const preview = await user.ok("preview_order");
    assert.deepEqual(
      preview.items.map((item: any) => [item.dishId, item.quantity, item.unitPrice, item.lineTotal]),
      [["D0001", 2, 500.5, 1001], ["D0005", 3, 1, 3]],
    );
    // Item prices only: there are no delivery fees or taxes.
    assert.equal(preview.total, 1004);
    assert.deepEqual(preview.restaurant, { id: "R001", name: "Kitchen R001" });
    assert.equal(preview.requiresExtraConfirmation, false);
    assert.equal(preview.previewId, preview.confirmationId);
    assert.ok(preview.etaMinutes > 0);
    // Evaluation users have no street address; orders go to the profile city.
    assert.equal(preview.address, null);
    const ttl = Date.parse(preview.expiresAt) - start;
    assert.ok(ttl >= 600_000 && ttl < 660_000, String(ttl));
    const stored = await database.db.query(
      "SELECT user_id, total_paise, consumed_at FROM order_confirmations WHERE id = $1",
      [preview.confirmationId],
    );
    assert.deepEqual(stored.rows, [{ user_id: user.id, total_paise: 100400, consumed_at: null }]);
    assert.equal((await state()).orders, orders);

    await database.db.query("UPDATE profiles SET address = '1 Test Street' WHERE user_id = $1", [user.id]);
    assert.equal((await user.ok("preview_order")).address, "1 Test Street");
  });

  test("a preview expires, goes stale when the cart changes and can be used once", async (t) => {
    const user = await shopper(t);
    const place = (confirmationId: string, later = 0) =>
      placeOrder(commerce(database.db, { now: () => new Date(Date.now() + later) }), user.id, { confirmationId });
    await user.ok("add_to_cart", { dishId: "D0001", quantity: 1 });
    const first = await user.ok("preview_order");
    await assert.rejects(place(first.confirmationId, 601_000), { code: "CONFIRMATION_EXPIRED" });
    await user.ok("add_to_cart", { dishId: "D0001", quantity: 1 });
    await assert.rejects(place(first.confirmationId), { code: "CONFIRMATION_STALE" });
    const second = await user.ok("preview_order");
    await place(second.confirmationId);
    await assert.rejects(place(second.confirmationId), { code: "CONFIRMATION_USED" });
    await user.refused("preview_order", {}, "EMPTY_CART");
  });

  test("preview rechecks the city, diet, allergens and whether the restaurant is open", async (t) => {
    const user = await shopper(t);
    await user.ok("add_to_cart", { dishId: "D0002", quantity: 1 });
    const profile = (column: "city" | "diet" | "allergens", value: unknown) =>
      database.db.query(`UPDATE profiles SET ${column} = $2 WHERE user_id = $1`, [user.id, value]);

    await profile("city", null);
    await user.refused("preview_order", {}, "CITY_REQUIRED");
    await profile("city", "Mumbai");
    await user.refused("preview_order", {}, "NOT_DELIVERABLE");
    await profile("city", "Bengaluru");
    await profile("allergens", ["peanut"]);
    await user.refused("preview_order", {}, "ALLERGEN_BLOCKED");
    await profile("allergens", []);
    await user.refused("preview_order", { restrictions: { diet: "jain" } }, "DIET_BLOCKED");

    const other = await shopper(t);
    await other.ok("add_to_cart", { dishId: "D0007", quantity: 1 });
    await database.db.query("UPDATE restaurants SET is_open = false WHERE id = 'R002'");
    t.after(() => database.db.query("UPDATE restaurants SET is_open = true WHERE id = 'R002'"));
    await other.refused("preview_order", {}, "RESTAURANT_CLOSED");
  });

  test("extra confirmation is required above INR 2000 and not at exactly INR 2000", async (t) => {
    const user = await shopper(t);
    await user.ok("add_to_cart", { dishId: "D0001", quantity: 4 });
    const exact = await user.ok("preview_order");
    assert.deepEqual([exact.total, exact.requiresExtraConfirmation], [2000, false]);

    // One paisa over.
    await database.db.query("UPDATE dishes SET price_paise = 1 WHERE id = 'D0005'");
    t.after(() => database.db.query("UPDATE dishes SET price_paise = 100 WHERE id = 'D0005'"));
    await user.ok("add_to_cart", { dishId: "D0005", quantity: 1 });
    const above = await user.ok("preview_order");
    assert.deepEqual([above.total, above.requiresExtraConfirmation], [2000.01, true]);
  });

  test("an unexpected failure saves none of the request's restrictions", async (t) => {
    /** Fails the first statement matching `statement` once the restrictions have been written. */
    let statement: RegExp | undefined;
    let restricted = false;
    const reached: string[] = [];
    const db = {
      query: (text: string, values?: unknown[]) => database.db.query(text, values),
      connect: connectThrough(database.db, (client) => ({
        async query(text: string, values?: unknown[]) {
          if (restricted && statement?.test(text)) {
            restricted = false;
            reached.push(statement.source);
            throw new Error("connection lost");
          }
          const result = await client.query(text, values);
          if (statement && text.startsWith("UPDATE carts SET temp_diets")) restricted = true;
          return result;
        },
      })),
    } as unknown as Db;
    const server = await serve({ db, limits: LIMITS });
    t.after(() => server.close());
    const user = await shopper(t, {}, server);
    await user.ok("add_to_cart", { dishId: "D0001", quantity: 1 });
    const unchanged = await state();
    t.mock.method(console, "error", () => {});

    const add = (dishId: string) => ({ dishId, quantity: 1, restrictions: STRICTER });
    const preview = { restrictions: STRICTER };
    const cases: [string, Record<string, unknown>, RegExp][] = [
      // While changing the cart.
      ["add_to_cart", add("D0001"), /FROM profiles/],
      ["add_to_cart", add("D0001"), /INSERT INTO cart_items/],
      ["add_to_cart", add("D0001"), /temp_max_total_paise FROM carts/],
      ["add_to_cart", add("D0001"), /^COMMIT/],
      // While refusing: D0004 is blocked by the requested diet.
      ["add_to_cart", add("D0004"), /^ROLLBACK TO SAVEPOINT/],
      ["add_to_cart", add("D0004"), /temp_max_total_paise FROM carts/],
      ["add_to_cart", add("D0004"), /^COMMIT/],
      // While previewing.
      ["preview_order", preview, /FROM restaurants/],
      ["preview_order", preview, /INSERT INTO order_confirmations/],
      ["preview_order", preview, /^COMMIT/],
    ];
    for (const [name, args, failing] of cases) {
      [statement, restricted] = [failing, false];
      const label = `${name} ${failing.source}`;
      assert.deepEqual(await user.call(name, args), { isError: true, data: { error: "INTERNAL_ERROR" } }, label);
      assert.deepEqual(await state(), unchanged, label);
    }
    statement = /FROM dishes/;
    await assert.rejects(searchRestaurants(commerce(db), user.id, { restrictions: STRICTER }), /connection lost/);
    assert.deepEqual(await state(), unchanged);
    assert.equal(reached.length, cases.length + 1);

    // The same requests succeed or are refused normally afterwards, and then the restrictions are kept.
    statement = undefined;
    await user.refused("add_to_cart", add("D0004"), "DIET_BLOCKED");
    const cart = await user.ok("view_cart");
    assert.deepEqual(cart.restrictions, { diets: ["veg"], allergens: ["soy"], maxTotal: 1500 });
    assert.deepEqual(quantities(cart), [["D0001", 1]]);
  });

  test("an evaluation token can clear its own cart and restrictions, and nothing else", async (t) => {
    const alice = await shopper(t, { allergens: ["peanut"], budget: 1800 });
    const bob = await shopper(t);
    await alice.ok("add_to_cart", { dishId: "D0001", quantity: 1, restrictions: STRICTER });
    await bob.ok("add_to_cart", { dishId: "D0001", quantity: 1, restrictions: STRICTER });
    const preview = await alice.ok("preview_order");
    const bobs = await bob.ok("view_cart");
    const clear = (headers: Record<string, string> = {}) => app.call("DELETE", "/api/cart", { headers });
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

    // Neither the agent's tools nor later requests relax anything.
    await alice.ok("add_to_cart", { dishId: "D0001", setQuantity: 1, restrictions: { maxTotal: 100000 } });
    assert.equal((await alice.ok("view_cart")).restrictions.maxTotal, 1500);

    const signup = await app.call("POST", "/api/auth/signup", {
      body: { email: "reset@example.com", password: "long enough password" },
    });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const web = await app.call("POST", "/api/mcp-tokens", { body: {}, headers: { cookie } });
    for (const headers of [
      {},
      bearer("tg_mcp_unknown"),
      { authorization: "Basic abc" },
      // A web user's token cannot, and a bad header is not rescued by a good cookie.
      bearer(web.body.token),
      { ...bearer("tg_mcp_unknown"), cookie },
    ]) {
      assert.equal((await clear(headers)).status, 401, JSON.stringify(Object.keys(headers)));
    }
    // The token opens no other web route.
    assert.equal((await app.call("GET", "/api/cart", { headers: bearer(alice.token) })).status, 401);
    assert.equal((await clear({ ...bearer(alice.token), origin: "https://evil.example" })).status, 403);
    assert.equal((await alice.ok("view_cart")).items.length, 1);

    // Another user's cookie alongside the token changes nothing about whose cart is cleared.
    assert.equal((await clear({ ...bearer(alice.token), cookie })).status, 204);
    const cleared = await alice.ok("view_cart");
    assert.deepEqual([cleared.items, cleared.restrictions], [[], { diets: [], allergens: [], maxTotal: null }]);
    assert.deepEqual(cleared.effectiveRestrictions, { diet: "nonveg", allergens: ["peanut"], maxTotal: 1800 });
    assert.deepEqual(await bob.ok("view_cart"), bobs);
    await assert.rejects(placeOrder(commerce(database.db), alice.id, { confirmationId: preview.confirmationId }), {
      code: "CONFIRMATION_STALE",
    });

    await database.db.query("UPDATE mcp_tokens SET revoked_at = now() WHERE user_id = $1", [bob.id]);
    assert.equal((await clear(bearer(bob.token))).status, 401);
  });

  test("rupee amounts are exact to the paisa; the published schema cannot say so", async (t) => {
    const user = await shopper(t);
    const { tools } = await user.client.listTools();
    const validator = new AjvJsonSchemaValidator();
    const schema = validator.getValidator(tools.find((tool) => tool.name === "preview_order")!.inputSchema as any);
    await user.ok("add_to_cart", { dishId: "D0005", quantity: 1 });
    const preview = (maxTotal: number) => rawCall(user.token, "preview_order", JSON.stringify({ restrictions: { maxTotal } }));

    for (const amount of [100000, 2000.01, 2000, 19.99, 1.01]) {
      assert.equal(schema({ restrictions: { maxTotal: amount } }).valid, true, String(amount));
      assert.equal((await preview(amount)).isError ?? false, false, String(amount));
    }
    assert.equal((await preview(0.07)).structuredContent.error, "BUDGET_EXCEEDED");
    for (const amount of [1.234, 0.070000001, 19.999999999, 2000.000000001, 0.009999999999]) {
      assert.equal((await preview(amount)).structuredContent.error, "INVALID_INPUT", String(amount));
    }
    // Why the schema does not use it: the SDK's validator refuses valid amounts.
    const multipleOf = validator.getValidator({ type: "number", multipleOf: 0.01 } as any);
    assert.deepEqual([0.07, 19.99].map((amount) => multipleOf(amount).valid), [false, false]);
  });

  test("unknown argument names are not repeated back", async (t) => {
    const user = await shopper(t);
    const key = "sk-live-4f9a_password=hunter2";
    for (const [name, args] of [
      ["add_to_cart", { dishId: "D0001", quantity: 1, [key]: 1 }],
      ["add_to_cart", { dishId: "D0001", quantity: 1, restrictions: { [key]: 1 } }],
      ["preview_order", { [key]: 1 }],
    ] as const) {
      const data = await user.refused(name, args, "INVALID_INPUT");
      const field = "restrictions" in args ? "restrictions" : "";
      assert.deepEqual(data.details, [{ field, message: "Unrecognized key" }]);
    }
    const rest = await app.call("PATCH", "/api/profile", {
      body: { [key]: 1 },
      headers: { cookie: (await app.call("POST", "/api/auth/signup", {
        body: { email: "keys@example.com", password: "long enough password" },
      })).headers.get("set-cookie")!.split(";")[0]! },
    });
    assert.equal(rest.status, 400);
    assert.ok(!rest.text.includes("hunter2"), rest.text);
    assert.deepEqual(rest.body.details[0], { field: "", message: "Unrecognized key" });
  });

  test("a database failure midway rolls back and is reported without its details", async (t) => {
    const secret = "password=hunter2 postgresql://u:pw@db/app";
    let failOn: RegExp | undefined;
    const db = {
      query: (text: string, values?: unknown[]) => database.db.query(text, values),
      connect: connectThrough(database.db, (client) => ({
        query: (text: string, values?: unknown[]) =>
          failOn?.test(text) ? Promise.reject(new Error(secret)) : client.query(text, values),
      })),
    } as unknown as Db;
    const server = await serve({ db, limits: LIMITS });
    t.after(() => server.close());
    const user = await shopper(t, {}, server);
    await user.ok("add_to_cart", { dishId: "D0001", quantity: 1 });
    const unchanged = await state();
    const logged = t.mock.method(console, "error", () => {});

    for (const [name, args, statement] of [
      // After the old restaurant's items have been deleted.
      ["add_to_cart", { dishId: "D0007", quantity: 1, replaceCart: true }, /INSERT INTO cart_items/],
      ["preview_order", {}, /INSERT INTO order_confirmations/],
    ] as const) {
      failOn = statement;
      assert.deepEqual(await user.call(name, args), { isError: true, data: { error: "INTERNAL_ERROR" } }, name);
    }
    failOn = undefined;
    assert.deepEqual(await state(), unchanged);
    assert.deepEqual(
      logged.mock.calls.map((call) => call.arguments),
      Array(2).fill(["MCP tool failed:", "Unexpected error"]),
    );
  });
});
