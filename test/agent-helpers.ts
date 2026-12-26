import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ModelProvider, ModelReply, ModelRequest, Part } from "../src/agent/provider.js";
import type { AppOptions } from "../src/app.js";
import type { AgentOptions } from "../src/routes/chat.js";
import { importDataset } from "../src/db/seed.js";
import { fixtures, writeDataset } from "./fixtures.js";
import { serve, startDatabase } from "./helpers.js";

export type Step = (request: ModelRequest) => Part[] | Promise<Part[] | ModelReply>;

/** A scripted stand-in for Gemini. No test reaches the network. */
export function mockModel() {
  const script: Step[] = [];
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    async generate(request) {
      requests.push({ ...request, contents: structuredClone(request.contents) });
      const step = script.shift();
      assert.ok(step, "the model was called more often than scripted");
      const out = await step(request);
      const reply = Array.isArray(out) ? { parts: out, finishReason: "STOP", usage: { promptTokens: 10, outputTokens: 5 } } : out;
      for (const part of reply.parts) if (part.text) request.onText(part.text);
      return reply;
    },
  };
  return { provider, script, requests };
}

export const call = (name: string, args: Record<string, unknown> = {}): Step => () => [
  { functionCall: { id: randomUUID(), name, args } },
];
export const say = (text: string): Step => () => [{ text }];

/** The responses the model received for its most recent calls. */
export const lastResponses = (request: ModelRequest) =>
  request.contents.at(-1)!.parts!.map((part) => part.functionResponse!.response as any);

export function parseEvents(text: string) {
  return text
    .split("\n\n")
    // Lines starting with a colon are heartbeats.
    .filter((block) => block && !block.startsWith(":"))
    .map((block) => {
      const [event, data] = block.split("\n");
      return { event: event!.slice("event: ".length), data: JSON.parse(data!.slice("data: ".length)) };
    });
}

const generous = { windowMs: 60_000, limit: 100_000 };
const LIMITS = {
  signup: generous, chat: generous, chatDaily: generous, chatGlobal: generous, chatState: generous,
  mcp: generous, commerce: generous,
};

export async function agentFixture(agent: Partial<AgentOptions> = {}, options: Partial<AppOptions> = {}, data = fixtures()) {
  const database = await startDatabase();
  const dataset = await writeDataset(data);
  await importDataset(database.db, dataset.directory);
  await dataset.remove();
  const model = mockModel();
  const clock = { now: Date.now() };
  const app = await serve({
    db: database.db,
    limits: LIMITS,
    settings: { now: () => new Date(clock.now) },
    agent: { provider: model.provider, ...agent },
    ...options,
  });

  async function user(profile: Record<string, unknown> = { city: "Bengaluru", diet: "nonveg" }) {
    const signup = await app.call("POST", "/api/auth/signup", {
      body: { email: `${randomUUID()}@example.com`, password: "correct horse battery" },
    });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const headers = { cookie };
    await app.call("PATCH", "/api/profile", { headers, body: profile });
    const id = (await database.db.query("SELECT user_id FROM sessions ORDER BY created_at DESC LIMIT 1")).rows[0]
      .user_id as string;
    const conversation = async () =>
      (await app.call("POST", "/api/chat/conversations", { headers, body: {} })).body.conversationId as string;
    const conversationId = await conversation();

    async function send(message: string, steps: Step[] = [say("ok")], extra: { messageId?: string; operationId?: string; to?: string } = {}) {
      model.script.push(...steps);
      const response = await app.call("POST", `/api/chat/conversations/${extra.to ?? conversationId}/messages`, {
        headers,
        body: {
          messageId: extra.messageId ?? randomUUID(),
          ...(extra.operationId ? { operationId: extra.operationId } : {}),
          message,
        },
      });
      const events = response.status === 200 ? parseEvents(response.text) : [];
      return {
        ...response,
        events,
        of: (name: string) => events.filter((event) => event.event === name).map((event) => event.data),
      };
    }
    const decide = (approval: any, decision = "approve", to = conversationId) =>
      app.call("POST", `/api/chat/conversations/${to}/approvals/${approval.approvalId}`, {
        headers,
        body: { decision, challenge: approval.challenge },
      });
    const cancel = (card: any, decision = "approve") =>
      app.call("POST", `/api/chat/conversations/${conversationId}/cancellations/${card.cancellationId}`, {
        headers,
        body: { decision, challenge: card.challenge },
      });
    /** Puts a dish in the cart through the assistant and returns the approval card. */
    async function preview(dishId = "D0001", quantity = 1) {
      const turn = await send("order it", [
        call("search_restaurants"),
        call("add_to_cart", { dishId, setQuantity: quantity, replaceCart: true }),
        call("preview_order"),
        say("Please approve."),
      ]);
      const [approval] = turn.of("approval_required");
      assert.ok(approval, turn.text);
      return approval;
    }
    return { id, headers, conversationId, conversation, send, decide, cancel, preview };
  }

  const count = async (table: "orders" | "order_confirmations", userId: string) =>
    (await database.db.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [userId])).rows[0].n as number;

  const stop = async () => {
    await app.close();
    await database.stop();
  };
  return { database, app, model, clock, user, count, stop };
}
