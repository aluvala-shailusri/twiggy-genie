import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { mcpGateway } from "../src/agent/tools.js";
import { commerce } from "../src/services/policy.js";
import { startDatabase } from "./helpers.js";

const generous = { windowMs: 60_000, limit: 100_000 };
const limits = { mcp: generous, mcpFailedAuth: generous };
let database: Awaited<ReturnType<typeof startDatabase>>;
before(async () => {
  database = await startDatabase();
});
after(() => database?.stop());

/** Records the credentials the gateway's own clients send, so that they can be replayed without them. */
function capture(t: TestContext) {
  const real = globalThis.fetch;
  const seen: { url: string; authorization: string }[] = [];
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get("authorization");
    if (authorization) seen.push({ url: String(input), authorization });
    return real(input, init);
  });
  /** A raw request on a new connection: its refusal can only be the listener's. */
  const replay = ({ url, authorization }: (typeof seen)[number]) =>
    real(url, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        connection: "close",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  return { seen, replay };
}

test("an agent credential stops working when it expires, even if its session was not closed", async (t) => {
  const { seen, replay } = capture(t);
  const gateway = mcpGateway(commerce(database.db), limits, { ttlMs: 1500 });
  t.after(() => gateway.close());
  const session = await gateway(randomUUID());
  t.after(() => session.close());
  // Authenticated: the refusal is the shop's, for a user with no profile.
  assert.equal((await session.call("view_cart", {})).data.error, "NOT_FOUND");
  assert.equal((await replay(seen.at(-1)!)).status, 200);
  await delay(1600);
  assert.equal((await replay(seen.at(-1)!)).status, 401);
  await assert.rejects(session.call("view_cart", {}));
});

test("closing a session revokes it, and closing the gateway ends the listener", async (t) => {
  const { seen, replay } = capture(t);
  const gateway = mcpGateway(commerce(database.db), limits);
  t.after(() => gateway.close());
  const closed = await gateway(randomUUID());
  const old = seen.at(-1)!;
  assert.equal((await replay(old)).status, 200);
  const open = await gateway(randomUUID());
  const current = seen.at(-1)!;
  assert.notEqual(current.authorization, old.authorization);
  await closed.close();
  assert.equal((await replay(old)).status, 401);
  // Only that credential: the other session and its token still work.
  assert.equal((await replay(current)).status, 200);

  await gateway.close();
  await assert.rejects(replay(current), (error: Error & { cause?: { code?: string } }) => error.cause?.code === "ECONNREFUSED");
  await assert.rejects(gateway(randomUUID()), /closed/);
  await open.close();
});
