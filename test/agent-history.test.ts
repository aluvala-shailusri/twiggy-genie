/** Listing a user's earlier conversations so a client can resume one. */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { agentFixture, say } from "./agent-helpers.js";

describe("conversation history", () => {
  let fx: Awaited<ReturnType<typeof agentFixture>>;
  before(async () => {
    fx = await agentFixture();
  });
  after(async () => {
    await fx.stop();
  });

  const list = (headers: Record<string, string> | undefined, query = "") =>
    fx.app.call("GET", `/api/chat/conversations${query}`, { headers });

  test("requires a session", async () => {
    const response = await list(undefined);
    assert.equal(response.status, 401);
  });

  test("no history is an empty array", async () => {
    const alice = await fx.user();
    await fx.database.db.query("DELETE FROM agent_conversations WHERE user_id = $1", [alice.id]);
    const empty = await list(alice.headers);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body, { conversations: [], nextCursor: null });
  });

  test("only the owner's conversations are listed", async () => {
    const alice = await fx.user();
    const bob = await fx.user();
    await alice.send("alice secret dinner plan");
    const mine = await list(alice.headers);
    const theirs = await list(bob.headers);
    assert.equal(mine.body.conversations[0].preview, "alice secret dinner plan");
    assert.equal(theirs.body.conversations.length, 1);
    assert.equal(theirs.body.conversations[0].conversationId, bob.conversationId);
    assert.ok(!JSON.stringify(theirs.body).includes("alice secret"));
    assert.deepEqual(Object.keys(mine.body.conversations[0]).sort(), ["conversationId", "createdAt", "preview", "updatedAt"]);
  });

  test("preview is the latest user message, truncated to 80 characters", async () => {
    const user = await fx.user();
    await user.send("first question");
    await user.send("x".repeat(200), [say("ok")]);
    const { body } = await list(user.headers);
    assert.equal(body.conversations[0].preview, "x".repeat(80));
  });

  test("orders newest first and pages with a stable cursor, including equal timestamps", async () => {
    const user = await fx.user();
    const ids = [user.conversationId];
    for (let i = 0; i < 4; i++) ids.push(await user.conversation());
    // Three share one timestamp; the others are older and newer.
    const stamps = ["2030-01-01T00:00:00.000001Z", "2030-01-02T00:00:00Z", "2030-01-02T00:00:00Z", "2030-01-02T00:00:00Z", "2030-01-03T00:00:00Z"];
    for (const [i, id] of ids.entries()) {
      await fx.database.db.query("UPDATE agent_conversations SET updated_at = $2 WHERE id = $1", [id, stamps[i]]);
    }
    const expected = [
      ids[4]!,
      ...[ids[1]!, ids[2]!, ids[3]!].sort().reverse(),
      ids[0]!,
    ];
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `?limit=2${cursor ? `&cursor=${cursor}` : ""}`;
      const page = await list(user.headers, query);
      assert.equal(page.status, 200);
      seen.push(...page.body.conversations.map((c: any) => c.conversationId));
      cursor = page.body.nextCursor;
      pages++;
    } while (cursor);
    assert.equal(pages, 3);
    assert.deepEqual(seen, expected);
  });

  test("limit defaults to and is capped at 20; bad values are rejected", async () => {
    const user = await fx.user();
    assert.equal((await list(user.headers, "?limit=21")).status, 400);
    assert.equal((await list(user.headers, "?limit=0")).status, 400);
    assert.equal((await list(user.headers, "?limit=abc")).status, 400);
    assert.equal((await list(user.headers, "?limit=20")).status, 200);
  });

  test("a malformed or forged cursor is rejected", async () => {
    const user = await fx.user();
    const forged = Buffer.from("2030-01-01' OR 1=1 --|x").toString("base64url");
    for (const cursor of ["not-a-cursor", "!!!", forged, Buffer.from("{}").toString("base64url")]) {
      const response = await list(user.headers, `?cursor=${encodeURIComponent(cursor)}`);
      assert.equal(response.status, 400, cursor);
      assert.equal(response.body.error, "INVALID_CURSOR");
    }
  });
});
