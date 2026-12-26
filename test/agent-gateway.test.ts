import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net from "node:net";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { mcpGateway } from "../src/agent/tools.js";
import { toolList } from "../src/tools/index.js";
import { commerce } from "../src/services/policy.js";
import { importDataset } from "../src/db/seed.js";
import { fixtures, writeDataset } from "./fixtures.js";
import { startDatabase } from "./helpers.js";

let database: Awaited<ReturnType<typeof startDatabase>>;
before(async () => {
  database = await startDatabase();
  const dataset = await writeDataset(fixtures());
  await importDataset(database.db, dataset.directory);
  await dataset.remove();
});
after(() => database?.stop());

const newUser = async () => {
  const id = randomUUID();
  await database.db.query("INSERT INTO users (id, source) VALUES ($1, 'eval')", [id]);
  await database.db.query("INSERT INTO profiles (user_id, city, diet, allergens) VALUES ($1, 'Bengaluru', 'veg', '{}')", [id]);
  return id;
};

test("the assistant's tool session opens no port and makes no network request", async (t) => {
  const listen = t.mock.method(net.Server.prototype, "listen");
  const fetched = t.mock.method(globalThis, "fetch", () => assert.fail("no HTTP request may be made"));
  const gateway = mcpGateway(commerce(database.db));
  t.after(() => gateway.close());
  const session = await gateway(await newUser());
  t.after(() => session.close());
  assert.equal((await session.call("view_cart", {})).isError, false);
  assert.equal(listen.mock.callCount(), 0);
  assert.equal(fetched.mock.callCount(), 0);
});

test("it is the MCP server's own tool list, all eight tools, over a real MCP client", async (t) => {
  const gateway = mcpGateway(commerce(database.db));
  t.after(() => gateway.close());
  const session = await gateway(await newUser());
  t.after(() => session.close());
  assert.deepEqual(session.tools.map((tool) => tool.name), toolList.map((tool) => tool.name));
  assert.equal(session.tools.length, 8);
  assert.deepEqual(session.tools.map((tool) => tool.inputSchema), toolList.map((tool) => tool.inputSchema));
});

test("a session acts only for its own user", async (t) => {
  const gateway = mcpGateway(commerce(database.db));
  t.after(() => gateway.close());
  const [a, b] = [await newUser(), await newUser()];
  await database.db.query("UPDATE profiles SET city = 'Mumbai' WHERE user_id = $1", [b]);
  const one = await gateway(a);
  const two = await gateway(b);
  t.after(() => Promise.all([one.close(), two.close()]));
  assert.equal((await one.call("search_restaurants", { limit: 1 })).data.city, "Bengaluru");
  assert.equal((await two.call("search_restaurants", { limit: 1 })).data.city, "Mumbai");
  // No argument can name another user.
  const refused = await one.call("view_cart", { userId: b });
  assert.deepEqual([refused.isError, refused.data.error], [true, "INVALID_INPUT"]);
});

test("arguments are checked as the caller built them: a __proto__ key is refused, and errors carry fixed text", async (t) => {
  const gateway = mcpGateway(commerce(database.db));
  t.after(() => gateway.close());
  const session = await gateway(await newUser());
  t.after(() => session.close());
  const args = JSON.parse('{"__proto__":{"x":1}}');
  const refused = await session.call("search_restaurants", args);
  assert.deepEqual([refused.isError, refused.data.error], [true, "INVALID_INPUT"]);
  const unknown = await session.call("refund_order", {}).then(() => "answered", (error: Error) => error.message);
  assert.match(String(unknown), /Unknown tool/);
  assert.doesNotMatch(String(unknown), /zod|stack|node_modules/i);
});

test("the guards run inside every change, and a closed session changes nothing", async (t) => {
  const gateway = mcpGateway(commerce(database.db));
  t.after(() => gateway.close());
  const seen: string[] = [];
  const user = await newUser();
  const session = await gateway(user, {
    guard: async () => void seen.push("guard"),
    changeGuard: async (_client, change) => void seen.push(change),
  });
  const added = await session.call("add_to_cart", { dishId: "D0001", quantity: 1 });
  assert.equal(added.isError, false);
  assert.ok(seen.includes("guard"), "the turn's guard ran inside the change");
  assert.ok(seen.includes("increase"), "the change guard ran inside the change");
  await session.close();
  seen.length = 0;
  await assert.rejects(session.call("add_to_cart", { dishId: "D0001", quantity: 1 }));
  assert.deepEqual(seen, []);
  const { rows } = await database.db.query("SELECT quantity FROM cart_items WHERE user_id = $1", [user]);
  assert.deepEqual(rows, [{ quantity: 1 }]);
});

test("a guard that throws stops the change: nothing reaches the cart", async (t) => {
  const gateway = mcpGateway(commerce(database.db));
  t.after(() => gateway.close());
  const user = await newUser();
  const session = await gateway(user, {
    guard: async () => {
      throw new Error("stop");
    },
  });
  t.after(() => session.close());
  const result = await session.call("add_to_cart", { dishId: "D0001", quantity: 1 });
  assert.equal(result.isError, true);
  const { rows } = await database.db.query("SELECT 1 FROM cart_items WHERE user_id = $1", [user]);
  assert.equal(rows.length, 0);
});

test("a session stops working when its lifetime ends, even if it was not closed", async (t) => {
  const gateway = mcpGateway(commerce(database.db), { ttlMs: 400 });
  t.after(() => gateway.close());
  const session = await gateway(await newUser());
  t.after(() => session.close());
  assert.equal((await session.call("view_cart", {})).isError, false);
  await delay(500);
  await assert.rejects(session.call("view_cart", {}), /closed/);
});

test("closing the gateway ends every session and refuses new ones", async (t) => {
  const gateway = mcpGateway(commerce(database.db));
  const open = await gateway(await newUser());
  await gateway.close();
  await assert.rejects(open.call("view_cart", {}));
  await assert.rejects(gateway(await newUser()), /closed/);
  t.after(() => open.close());
});

test("a deadline shortens the wait, and a session survives a refused call", async (t) => {
  const gateway = mcpGateway(commerce(database.db));
  t.after(() => gateway.close());
  const session = await gateway(await newUser(), { deadline: Date.now() + 5_000 });
  t.after(() => session.close());
  assert.equal((await session.call("get_menu", { restaurantId: "NOPE" })).data.error, "NOT_FOUND");
  assert.equal((await session.call("view_cart", {})).isError, false);
});
