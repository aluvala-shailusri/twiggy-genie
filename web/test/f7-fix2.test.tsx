import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { App } from "../src/App";
import { deferred, json, shop } from "./shop";

const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = uuid(1);
const B = uuid(2);
const NEW = uuid(3);
const OP = uuid(90);
const OP2 = uuid(93);
const REVIEW = uuid(91);
const REVIEW2 = uuid(92);
const APPROVAL = uuid(50);
const CHALLENGE = uuid(60);

const sse = (events: Array<[string, unknown]>, end: "close" | "error" = "close") => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const [name, data] of events) controller.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
      if (end === "error") controller.error(new Error("connection reset"));
      else controller.close();
    },
  });
  return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
};

const conversation = (id: string, extra: Record<string, unknown> = {}) => ({
  conversationId: id,
  messages: [],
  approval: null,
  cancellation: null,
  cartProposal: null,
  cartReconciliation: null,
  ...extra,
});

const cartView = {
  restaurant: { id: "R1", name: "Spice Room", isOpen: true },
  items: [{ dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 }],
  total: 200,
  etaMinutes: 40,
  budget: 500,
  effectiveRestrictions: { diet: "veg", allergens: [], maxTotal: 500 },
  restrictions: { diets: [], allergens: [], maxTotal: null },
  warnings: [],
};

function genie(start: { list?: Array<{ id: string; preview: string }>; conversations?: Record<string, unknown> } = {}) {
  const server = shop();
  const base = globalThis.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
  const state = {
    list: start.list ?? [],
    conversations: start.conversations ?? ({} as Record<string, unknown>),
    /** Conversation reads that wait to be released, by conversation id. */
    holdRead: {} as Record<string, (() => Promise<Response>) | undefined>,
    send: (() => sse([["complete", { stopReason: "STOP" }]])) as (id: string, body: any) => Promise<Response>,
    review: (() => json(200, { operationId: OP, challenge: REVIEW, expiresAt: "2026-12-26T12:00:00Z", cart: cartView })) as () => Promise<Response>,
    reconcile: (() => json(200, { cart: cartView })) as () => Promise<Response>,
    approve: (() => json(200, { approval: {} })) as () => Promise<Response>,
    created: NEW,
  };
  const chat: Array<{ method: string; path: string; body: any }> = [];
  const fetch = vi.fn((url: string, init: RequestInit = {}) => {
    if (!url.startsWith("/api/chat")) return base(url, init);
    const path = url.replace(/^\/api\/chat/, "").split("?")[0]!;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    chat.push({ method, path, body });
    if (path === "/conversations" && method === "GET")
      return json(200, { conversations: state.list.map((c) => ({ conversationId: c.id, preview: c.preview, createdAt: "2026-12-26T00:00:00Z", updatedAt: "2026-12-26T00:00:00Z" })), nextCursor: null });
    if (path === "/conversations" && method === "POST") return json(201, { conversationId: state.created });
    const messages = /^\/conversations\/([^/]+)\/messages$/.exec(path);
    if (messages && method === "POST") return state.send(messages[1]!, body);
    const read = /^\/conversations\/([^/]+)$/.exec(path);
    if (read && method === "GET") {
      const id = read[1]!;
      const held = state.holdRead[id];
      if (held) {
        state.holdRead[id] = undefined;
        return held();
      }
      return state.conversations[id] ? json(200, state.conversations[id]) : json(404, { error: "NOT_FOUND" });
    }
    if (/\/cart-operations\/[^/]+\/review$/.test(path)) return state.review();
    if (/\/cart-operations\/[^/]+\/reconcile$/.test(path)) return state.reconcile();
    if (/\/approvals\//.test(path)) return state.approve();
    return json(404, { error: "NOT_FOUND" });
  });
  vi.stubGlobal("fetch", fetch);
  const of = (method: string, pattern: RegExp) => chat.filter((c) => c.method === method && pattern.test(c.path));
  return { server, state, chat, of };
}

const open = async () => {
  window.location.hash = "#/genie";
  render(<App />);
  return userEvent.setup();
};
const history = () => within(screen.getByRole("complementary", { name: "Conversations" }));
const box = () => screen.getByRole("textbox", { name: "Message Genie" }) as HTMLTextAreaElement;
const sendButton = () => screen.getByRole("button", { name: /^(Send|Sending…)$/ });
const stale = () => {
  const wait = deferred();
  return { wait, hold: () => wait.answer() };
};

const uncertain = { cartReconciliation: { operationId: OP, requested: { dishId: "D1", quantity: 2 } } };
const card = () => within(screen.getByRole("region", { name: "Cart check" }));

test("F7-FIX-2 A: 409 CART_CHANGED then a failed refresh still removes the stale confirmation", async () => {
  const g = genie({ list: [{ id: A, preview: "x" }], conversations: { [A]: conversation(A, uncertain) } });
  g.state.reconcile = () => {
    // The follow-up conversation read fails.
    delete g.state.conversations[A];
    return json(409, { error: "CART_CHANGED" });
  };
  const user = await open();
  await screen.findByRole("region", { name: "Cart check" });
  await user.click(await card().findByRole("button", { name: "Review my cart" }));
  await user.click(await card().findByRole("button", { name: "This is my cart as it should be" }));
  await waitFor(() => expect(g.of("POST", /reconcile$/)).toHaveLength(1));
  await screen.findByText(/cart changed after you reviewed it/);
  expect(screen.queryByRole("button", { name: "This is my cart as it should be" })).toBeNull();
  expect(screen.queryByText(/server recorded/)).toBeNull();
  expect((screen.getByRole("button", { name: "Review my cart" }) as HTMLButtonElement).disabled).toBe(false);
  expect(g.of("POST", /reconcile$/)).toHaveLength(1);
});

test("F7-FIX-2 A: an unknown outcome (network failure) keeps the review, never claiming success", async () => {
  const g = genie({ list: [{ id: A, preview: "x" }], conversations: { [A]: conversation(A, uncertain) } });
  g.state.reconcile = () => Promise.reject(new TypeError("offline"));
  const user = await open();
  await screen.findByRole("region", { name: "Cart check" });
  await user.click(await card().findByRole("button", { name: "Review my cart" }));
  await user.click(await card().findByRole("button", { name: "This is my cart as it should be" }));
  await waitFor(() => expect(g.of("POST", /reconcile$/)).toHaveLength(1));
  expect(screen.queryByText(/server recorded/)).toBeNull();
});

test("F7-FIX-2 B: success for operation A never hides a new unresolved operation B", async () => {
  const g = genie({ list: [{ id: A, preview: "x" }], conversations: { [A]: conversation(A, uncertain) } });
  const user = await open();
  await screen.findByRole("region", { name: "Cart check" });
  await user.click(await card().findByRole("button", { name: "Review my cart" }));
  g.state.conversations[A] = conversation(A);
  await user.click(await card().findByRole("button", { name: "This is my cart as it should be" }));
  await screen.findByText(/server recorded/);

  g.state.send = () =>
    sse([
      ["cart_reconciliation_required", { operationId: OP2, requested: { dishId: "D2" } }],
      ["complete", { stopReason: "STOP" }],
    ]);
  g.state.conversations[A] = conversation(A, { cartReconciliation: { operationId: OP2, requested: { dishId: "D2" } } });
  await user.type(screen.getByRole("textbox", { name: "Message Genie" }), "add more");
  await user.click(screen.getByRole("button", { name: "Send" }));
  await screen.findByRole("button", { name: "Review my cart" });
  expect(screen.queryByText(/server recorded/)).toBeNull();
  await user.click(card().getByRole("button", { name: "Review my cart" }));
  expect(g.of("POST", new RegExp(`${A}/cart-operations/${OP2}/review$`))).toHaveLength(1);
});
