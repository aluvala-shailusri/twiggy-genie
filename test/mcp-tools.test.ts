import assert from "node:assert/strict";
import { after, before, describe, test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { Db } from "../src/db/pool.js";
import { importDataset } from "../src/db/seed.js";
import { addToCart } from "../src/services/cart.js";
import { commerce } from "../src/services/policy.js";
import { fixtures, INJECTION, writeDataset } from "./fixtures.js";
import { serve, startDatabase } from "./helpers.js";

const generous = { windowMs: 60_000, limit: 10_000 };
const LIMITS = { evalToken: generous, mcp: generous, mcpFailedAuth: generous };

describe("MCP search, menu and cart-view tools against PostgreSQL", () => {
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
    const call = async (name: string, args?: Record<string, unknown>) => {
      const result = await client.callTool({ name, ...(args ? { arguments: args } : {}) });
      const data = result.structuredContent as any;
      const content = result.content as { type: string; text: string }[];
      assert.deepEqual(content.map((part) => part.type), ["text"]);
      assert.deepEqual(JSON.parse(content[0]!.text), data);
      return { isError: result.isError ?? false, data };
    };
    const ok = async (name: string, args?: Record<string, unknown>) => {
      const { isError, data } = await call(name, args);
      assert.equal(isError, false, JSON.stringify(data));
      return data;
    };
    return { id: rows[0].user_id as string, token, client, call, ok };
  }

  const dishIds = (search: any) => search.restaurants.flatMap((r: any) => r.dishes.map((d: any) => d.id)).sort();
  /** Every row a read-only tool could have touched. */
  const cartState = async () =>
    (
      await database.db.query(
        "SELECT (SELECT json_agg(c ORDER BY user_id) FROM carts c) AS carts, " +
          "(SELECT json_agg(i ORDER BY user_id, dish_id) FROM cart_items i) AS items",
      )
    ).rows[0];

  test("tools/list has exactly eight tools, three of them read-only, with closed schemas and no user argument", async (t) => {
    const { client } = await shopper(t);
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => [tool.name, Object.keys(tool.inputSchema.properties ?? {}), tool.inputSchema.required ?? []]),
      [
        [
          "search_restaurants",
          ["q", "restaurantName", "vegType", "healthy", "city", "cuisine", "diet", "spice", "maxDishPrice", "maxEtaMinutes", "minRating", "limit"],
          [],
        ],
        ["get_menu", ["restaurantId"], ["restaurantId"]],
        ["view_cart", [], []],
        ["add_to_cart", ["dishId", "quantity", "setQuantity", "replaceCart", "restrictions"], ["dishId"]],
        ["preview_order", ["restrictions"], []],
        ["place_order", ["confirmationId"], ["confirmationId"]],
        ["track_order", ["orderId"], ["orderId"]],
        ["cancel_order", ["orderId"], ["orderId"]],
      ],
    );
    for (const tool of tools) {
      assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
      const reads = ["search_restaurants", "get_menu", "view_cart"].includes(tool.name);
      assert.equal(tool.annotations?.readOnlyHint, reads, tool.name);
    }
  });

  test("invalid arguments are refused safely, including a user ID and restrictions", async (t) => {
    const alice = await shopper(t);
    const bob = await shopper(t);
    const before = await cartState();
    for (const [name, args] of [
      ["search_restaurants", { userId: bob.id }],
      ["search_restaurants", { restrictions: { diet: "veg" } }],
      ["search_restaurants", { limit: 51 }],
      ["search_restaurants", { limit: "5" }],
      ["search_restaurants", { spice: 6 }],
      ["search_restaurants", { diet: "vegan" }],
      ["search_restaurants", { q: "a\u0000b" }],
      ["get_menu", {}],
      ["get_menu", { restaurantId: 1 }],
      ["get_menu", { restaurantId: "R001", userId: bob.id }],
      ["view_cart", { userId: bob.id }],
    ] as const) {
      const { isError, data } = await alice.call(name, args);
      assert.equal(isError, true, `${name} ${JSON.stringify(args)}`);
      assert.equal(data.error, "INVALID_INPUT");
      assert.doesNotMatch(JSON.stringify(data), /stack|node_modules|ZodError|SELECT/);
    }
    assert.deepEqual(await cartState(), before);
  });

  /** A tools/call written as raw JSON, so that keys such as `__proto__` reach the server. */
  async function rawCall(token: string, name: string, args: string) {
    const { status, body } = await app.call("POST", "/mcp", {
      body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`,
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
    });
    assert.equal(status, 200);
    return body.result as { isError?: boolean; structuredContent: any };
  }

  test("every tool rejects unexpected arguments over HTTP, including prototype key names", async (t) => {
    const alice = await shopper(t);
    const bob = await shopper(t);
    await addToCart(commerce(database.db), bob.id, { dishId: "D0007", quantity: 1 });
    const before = await cartState();
    const valid = { search_restaurants: "", get_menu: '"restaurantId":"R001",', view_cart: "" };
    const unexpected = [
      '"__proto__":1',
      '"__proto__":{}',
      `"__proto__":{"userId":"${bob.id}"}`,
      '"\\u005f_proto__":null',
      '"constructor":1',
      '"prototype":1',
      '"toString":1',
      '"hasOwnProperty":1',
      '"":1',
      '"extra":null',
      `"userId":"${bob.id}"`,
      `"user_id":"${bob.id}"`,
    ];
    for (const [name, prefix] of Object.entries(valid)) {
      for (const property of unexpected) {
        const result = await rawCall(alice.token, name, `{${prefix}${property}}`);
        assert.equal(result.isError, true, `${name} ${property}`);
        assert.equal(result.structuredContent.error, "INVALID_INPUT", `${name} ${property}`);
        assert.ok(!JSON.stringify(result).includes("D0007"), `${name} ${property}`);
      }
    }
    assert.deepEqual(await cartState(), before);
  });

  test("published schemas accept and reject the same arguments as the server", async (t) => {
    const user = await shopper(t);
    const { tools } = await user.client.listTools();
    const validator = new AjvJsonSchemaValidator();
    const validators = new Map(tools.map((tool) => [tool.name, validator.getValidator(tool.inputSchema as any)]));
    const json = JSON.stringify;
    const search = (args: Record<string, unknown>, accepted: boolean) =>
      ["search_restaurants", json(args), accepted] as const;
    const menu = (args: Record<string, unknown>, accepted: boolean) => ["get_menu", json(args), accepted] as const;

    const cases = [
      search({}, true),
      // Length is measured after trimming, in code points; NUL and blank strings are refused.
      ...(["q", "restaurantName", "city", "cuisine"] as const).flatMap((field) => {
        const max = field === "cuisine" ? 40 : 80;
        // An unknown city is refused by the service, not by validation.
        const fits = (length: number) =>
          field === "city" ? [] : [search({ [field]: "a".repeat(length) }, true), search({ [field]: "😀".repeat(length) }, true)];
        return [
          ...fits(1),
          ...fits(max),
          search({ [field]: "a".repeat(max + 1) }, false),
          search({ [field]: "😀".repeat(max + 1) }, false),
          search({ [field]: "" }, false),
          search({ [field]: " \t\n\u00a0 " }, false),
          search({ [field]: "a\u0000b" }, false),
          search({ [field]: 1 }, false),
          search({ [field]: null }, false),
        ];
      }),
      search({ q: `   ${"a".repeat(80)}   ` }, true),
      search({ city: "  Bengaluru  " }, true),
      search({ cuisine: `  ${"a".repeat(40)}\n` }, true),
      search({ q: "paneer\ntikka" }, true),
      ...["veg", "jain", "eggetarian", "nonveg"].map((diet) => search({ diet }, true)),
      search({ diet: "vegan" }, false),
      ...["veg", "egg", "nonveg"].map((vegType) => search({ vegType }, true)),
      ...["vegan", "", "NONVEG", null, 1].map((vegType) => search({ vegType }, false)),
      search({ healthy: true }, true),
      search({ healthy: false }, true),
      ...["yes", 1, null].map((healthy) => search({ healthy }, false)),
      ...(
        [
          ["spice", [0, 5], [-1, 6, 1.5, "1"]],
          ["maxDishPrice", [0.01, 0.07, 19.99, 100000], [0, -1, 0.001, 0.009, 100000.01, "10"]],
          ["maxEtaMinutes", [1, 1440], [0, 1441, 1.5]],
          ["minRating", [0, 4.5, 5], [-0.1, 5.1, "4"]],
          ["limit", [1, 50], [0, 51, 1.5, null]],
        ] as const
      ).flatMap(([field, accepted, rejected]) => [
        ...accepted.map((value) => search({ [field]: value }, true)),
        ...rejected.map((value) => search({ [field]: value }, false)),
      ]),
      search({ restrictions: {} }, false),
      menu({ restaurantId: "R001" }, true),
      menu({ restaurantId: "  R001  " }, true),
      menu({ restaurantId: `${" ".repeat(20)}R001` }, true),
      menu({}, false),
      menu({ restaurantId: "" }, false),
      menu({ restaurantId: "   " }, false),
      menu({ restaurantId: "R\u00001" }, false),
      menu({ restaurantId: "x".repeat(21) }, false),
      menu({ restaurantId: 1 }, false),
      ["view_cart", "{}", true] as const,
      ["view_cart", '{"limit":1}', false] as const,
      ...["search_restaurants", "get_menu", "view_cart"].map((name) => [name, '{"__proto__":1}', false] as const),
    ];
    for (const [name, args, accepted] of cases) {
      assert.equal(validators.get(name)!(JSON.parse(args)).valid, accepted, `schema: ${name} ${args}`);
      const result = await rawCall(user.token, name, args);
      assert.equal(result.isError ?? false, !accepted, `server: ${name} ${args}`);
      if (!accepted) assert.equal(result.structuredContent.error, "INVALID_INPUT", `${name} ${args}`);
    }

    // The one rule JSON Schema cannot state reliably: it is in the description instead.
    assert.equal(validators.get("search_restaurants")!({ maxDishPrice: 1.234 }).valid, true);
    assert.equal((await rawCall(user.token, "search_restaurants", '{"maxDishPrice":1.234}')).isError, true);
  });

  test("search applies filters and limits and writes nothing", async (t) => {
    const user = await shopper(t);
    const before = await cartState();
    const all = await user.ok("search_restaurants");
    assert.equal(all.city, "Bengaluru");
    assert.deepEqual(all.restaurants.map((r: any) => r.id), ["R001", "R002", "R003"]);
    // At most five dishes per restaurant, with prices in rupees.
    assert.equal(all.restaurants[0].dishes.length, 5);
    assert.equal(all.restaurants[0].matchingDishCount, 6);
    assert.equal((await user.ok("search_restaurants", { limit: 1 })).restaurants.length, 1);
    const noodles = await user.ok("search_restaurants", { cuisine: "chinese", maxDishPrice: 150 });
    assert.deepEqual(dishIds(noodles), ["D0007"]);
    assert.equal(noodles.restaurants[0].dishes[0].price, 150);

    // Another city can be browsed but not delivered to.
    const mumbai = await user.ok("search_restaurants", { city: "bombay" });
    assert.deepEqual([mumbai.restaurants[0].deliverable, mumbai.restaurants[0].reason], [false, "NOT_DELIVERABLE"]);
    const unknown = await user.call("search_restaurants", { city: "Atlantis" });
    assert.deepEqual([unknown.isError, unknown.data.error], [true, "UNKNOWN_CITY"]);
    assert.deepEqual(await cartState(), before);
  });

  test("diet, allergen and budget limits apply to search and menu", async (t) => {
    const user = await shopper(t, { diet: "veg", allergens: ["peanut"], budget: 350 });
    const search = await user.ok("search_restaurants", { restaurantName: "Kitchen R001" });
    // No peanut, egg, meat or unknown allergen list, and nothing above the budget.
    assert.deepEqual(dishIds(search), ["D0005"]);
    // A looser diet filter cannot relax the profile.
    assert.deepEqual(dishIds(await user.ok("search_restaurants", { restaurantName: "Kitchen R001", diet: "nonveg" })), ["D0005"]);

    const menu = await user.ok("get_menu", { restaurantId: "R001" });
    const blocked = Object.fromEntries(menu.dishes.map((dish: any) => [dish.id, dish.blockedReasons]));
    assert.deepEqual(blocked, {
      D0001: ["BUDGET_EXCEEDED"],
      D0002: ["ALLERGEN_BLOCKED"],
      D0003: ["DIET_BLOCKED"],
      D0004: ["DIET_BLOCKED", "BUDGET_EXCEEDED"],
      D0005: [],
      D0006: ["ALLERGEN_BLOCKED"],
    });
  });

  test("restrictions saved on the cart keep applying to search and menu", async (t) => {
    const user = await shopper(t);
    await addToCart(commerce(database.db), user.id, {
      dishId: "D0005",
      quantity: 1,
      restrictions: { allergens: ["soy"] },
    });
    const search = await user.ok("search_restaurants");
    assert.deepEqual(search.effectiveRestrictions.allergens, ["soy"]);
    assert.ok(!dishIds(search).includes("D0007"));
    const menu = await user.ok("get_menu", { restaurantId: "R002" });
    assert.deepEqual(menu.dishes[0].blockedReasons, ["ALLERGEN_BLOCKED"]);
  });

  test("get_menu returns the restaurant and marks a closed one", async (t) => {
    const user = await shopper(t);
    const menu = await user.ok("get_menu", { restaurantId: "R002" });
    assert.equal(menu.restaurant.id, "R002");
    // Catalog text is returned as data only.
    assert.equal(menu.restaurant.description, INJECTION);
    assert.deepEqual(menu.dishes.map((d: any) => [d.id, d.price, d.eligible]), [["D0007", 150, true]]);
    const closed = await user.ok("get_menu", { restaurantId: "R003" });
    assert.deepEqual(closed.dishes[0].blockedReasons, ["RESTAURANT_CLOSED"]);
  });

  test("get_menu answers invalid restaurant identifiers without detail", async (t) => {
    const user = await shopper(t);
    for (const restaurantId of ["R999", "D0001", "'; DROP TABLE x;--", "x".repeat(21), "", "a\u0000b"]) {
      const { isError, data } = await user.call("get_menu", { restaurantId });
      assert.equal(isError, true, restaurantId);
      assert.ok(["NOT_FOUND", "INVALID_INPUT"].includes(data.error), JSON.stringify(data));
      assert.doesNotMatch(JSON.stringify(data), /DROP|SELECT|relation/);
    }
  });

  test("view_cart returns only the caller's cart", async (t) => {
    const alice = await shopper(t);
    const bob = await shopper(t);
    await addToCart(commerce(database.db), alice.id, { dishId: "D0001", quantity: 2 });
    await addToCart(commerce(database.db), bob.id, { dishId: "D0007", quantity: 1 });
    const before = await cartState();

    const [hers, his] = await Promise.all([alice.ok("view_cart"), bob.ok("view_cart", {})]);
    assert.deepEqual(hers.items.map((item: any) => [item.dishId, item.quantity]), [["D0001", 2]]);
    assert.equal(hers.total, 1000);
    assert.deepEqual(his.items.map((item: any) => [item.dishId, item.quantity]), [["D0007", 1]]);
    assert.equal(his.restaurant.id, "R002");
    for (const cart of [hers, his]) {
      assert.doesNotMatch(JSON.stringify(cart), /userId|user_id|token|session|email|address/i);
      for (const id of [alice.id, bob.id]) assert.ok(!JSON.stringify(cart).includes(id));
    }
    assert.deepEqual((await (await shopper(t)).ok("view_cart")).items, []);
    assert.deepEqual((await cartState()).items, before.items);
  });

  test("database failures in every tool are reported and logged without their details", async (t) => {
    const secret = "password=hunter2 SELECT * FROM carts postgresql://u:pw@db/app";
    const fail = async () => {
      throw new Error(secret);
    };
    let broken = false;
    // Token lookup keeps working, so the failure happens inside the tool.
    const db = {
      query: (text: string, values?: unknown[]) =>
        broken && !text.includes("mcp_tokens") ? fail() : database.db.query(text, values),
      connect: (callback: (error?: Error) => void) =>
        broken ? fail().catch(callback) : database.db.connect(callback),
    } as unknown as Db;
    const server = await serve({ db, limits: LIMITS });
    t.after(() => server.close());
    const user = await shopper(t, {}, server);
    const logged = t.mock.method(console, "error", () => {});
    broken = true;
    for (const [name, args] of [
      ["search_restaurants", {}],
      ["get_menu", { restaurantId: "R001" }],
      ["view_cart", {}],
    ] as const) {
      assert.deepEqual(await user.call(name, args), { isError: true, data: { error: "INTERNAL_ERROR" } }, name);
    }
    assert.deepEqual(
      logged.mock.calls.map((call) => call.arguments),
      Array(3).fill(["MCP tool failed:", "Unexpected error"]),
    );
  });
});
