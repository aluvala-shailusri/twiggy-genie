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

// ---------------------------------------------------------------- F7-01

const uncertain = { cartReconciliation: { operationId: OP, requested: { dishId: "D1", quantity: 2 } } };

test("F7-01: the cart check is offered, reviewing changes nothing, and success is shown only after the server confirms", async () => {
  const g = genie({ list: [{ id: A, preview: "add idli" }], conversations: { [A]: conversation(A, uncertain) } });
  const wait = deferred();
  g.state.reconcile = () => wait.answer();
  const user = await open();
  const card = () => within(screen.getByRole("region", { name: "Cart check" }));
  await screen.findByRole("region", { name: "Cart check" });
  // Nothing is sent just because the card appeared.
  expect(g.of("POST", /cart-operations/)).toHaveLength(0);

  await user.click(card().getByRole("button", { name: "Review my cart" }));
  await card().findByText("2 × Idli");
  expect(g.of("POST", /review$/)[0]!.path).toBe(`/conversations/${A}/cart-operations/${OP}/review`);
  expect(g.of("POST", /review$/)[0]!.body).toEqual({});
  // Seeing the cart is not confirming it.
  expect(g.of("POST", /reconcile$/)).toHaveLength(0);

  await user.click(card().getByRole("button", { name: "This is my cart as it should be" }));
  await waitFor(() => expect(g.of("POST", /reconcile$/)).toHaveLength(1));
  expect(g.of("POST", /reconcile$/)[0]!.body).toEqual({ challenge: REVIEW });
  expect(screen.queryByText(/server recorded/)).toBeNull();

  g.state.conversations[A] = conversation(A);
  wait.release(await json(200, { cart: cartView }));
  await screen.findByText(/server recorded that you checked your cart/);
  expect(g.of("POST", /reconcile$/)).toHaveLength(1);
  expect(g.of("POST", /messages$/)).toHaveLength(0);
});

test("F7-01: CHECK_CART_FIRST in a live turn leads to the review card and a legitimate recovery", async () => {
  const g = genie();
  g.state.send = () =>
    sse([
      ["message_delta", { text: "Review your cart first.", source: "server" }],
      ["cart_reconciliation_required", { operationId: OP, requested: { dishId: "D1" } }],
      ["complete", { stopReason: "STOP" }],
    ]);
  g.state.conversations[NEW] = conversation(NEW, { messages: [{ role: "user", text: "add another idli" }, { role: "assistant", text: "Review your cart first." }], ...uncertain });
  const user = await open();
  await user.type(await screen.findByRole("textbox", { name: "Message Genie" }), "add another idli");
  await user.click(screen.getByRole("button", { name: "Send" }));
  const card = () => within(screen.getByRole("region", { name: "Cart check" }));
  await screen.findByRole("region", { name: "Cart check" });
  await user.click(card().getByRole("button", { name: "Review my cart" }));
  await card().findByText("2 × Idli");
  g.state.conversations[NEW] = conversation(NEW);
  await user.click(card().getByRole("button", { name: "This is my cart as it should be" }));
  await screen.findByText(/server recorded/);
  expect(g.of("POST", new RegExp(`${NEW}/cart-operations/${OP}/reconcile$`))[0]!.body).toEqual({ challenge: REVIEW });
  // The uncertain change was never sent again.
  expect(g.of("POST", /messages$/)).toHaveLength(1);
});

test("F7-01: a refusal is explained, the stale review is dropped, and nothing is retried", async () => {
  const g = genie({ list: [{ id: A, preview: "x" }], conversations: { [A]: conversation(A, uncertain) } });
  g.state.reconcile = () => json(409, { error: "CART_CHANGED" });
  const user = await open();
  await screen.findByRole("region", { name: "Cart check" });
  const card = () => within(screen.getByRole("region", { name: "Cart check" }));
  await user.click(await card().findByRole("button", { name: "Review my cart" }));
  await user.click(await card().findByRole("button", { name: "This is my cart as it should be" }));
  await card().findByText(/cart changed after you reviewed it/);
  expect(screen.queryByText(/server recorded/)).toBeNull();
  expect(g.of("POST", /reconcile$/)).toHaveLength(1);
  // A fresh review is needed, with its own challenge.
  g.state.review = () => json(200, { operationId: OP, challenge: REVIEW2, expiresAt: null, cart: cartView });
  g.state.reconcile = () => json(200, { cart: cartView });
  await user.click(await card().findByRole("button", { name: "Review my cart" }));
  await user.click(await card().findByRole("button", { name: "This is my cart as it should be" }));
  await screen.findByText(/server recorded/);
  expect(g.of("POST", /reconcile$/).map((c) => c.body.challenge)).toEqual([REVIEW, REVIEW2]);
});

test("F7-01: a late answer for one conversation cannot settle or show anything in another", async () => {
  const g = genie({
    list: [{ id: A, preview: "alpha" }, { id: B, preview: "beta" }],
    conversations: { [A]: conversation(A, uncertain), [B]: conversation(B, { messages: [{ role: "assistant", text: "Nothing pending." }] }) },
  });
  const wait = deferred();
  g.state.reconcile = () => wait.answer();
  const user = await open();
  await screen.findByRole("region", { name: "Cart check" });
  const card = () => within(screen.getByRole("region", { name: "Cart check" }));
  await user.click(await card().findByRole("button", { name: "Review my cart" }));
  await user.click(await card().findByRole("button", { name: "This is my cart as it should be" }));
  await waitFor(() => expect(g.of("POST", /reconcile$/)).toHaveLength(1));
  await user.click(history().getByRole("button", { name: "beta" }));
  await screen.findByText("Nothing pending.");
  wait.release(await json(200, { cart: cartView }));
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByRole("region", { name: "Cart check" })).toBeNull();
  expect(screen.queryByText(/server recorded/)).toBeNull();
});

// ---------------------------------------------------------------- F7-02

test("F7-02: New chat after a delayed conversation load settles and the composer works", async () => {
  const g = genie({ list: [{ id: A, preview: "alpha" }], conversations: { [A]: conversation(A, { messages: [{ role: "assistant", text: "From A." }] }) } });
  const slow = deferred();
  g.state.holdRead[A] = () => slow.answer();
  const user = await open();
  await screen.findByText("Opening conversation…");
  await user.click(history().getByRole("button", { name: "New chat" }));
  expect(screen.queryByText("Opening conversation…")).toBeNull();
  await screen.findByRole("heading", { name: "What are you hungry for?" });
  expect(sendButton().hasAttribute("disabled")).toBe(true); // empty draft only
  await user.type(box(), "hello");
  expect((sendButton() as HTMLButtonElement).disabled).toBe(false);

  // The old answer finally arrives and is ignored.
  slow.release(await json(200, conversation(A, { messages: [{ role: "assistant", text: "From A." }] })));
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByText("From A.")).toBeNull();
  expect(screen.queryByText("Opening conversation…")).toBeNull();
  g.state.conversations[NEW] = conversation(NEW);
  await user.click(sendButton());
  await waitFor(() => expect(g.of("POST", /messages$/)).toHaveLength(1));
  expect(g.of("POST", /messages$/)[0]!.path).toBe(`/conversations/${NEW}/messages`);
  expect(g.of("POST", /^\/conversations$/)).toHaveLength(1);
});

test("F7-02: chat A, delayed load, then chat B: only B is shown and the loading state ends", async () => {
  const g = genie({
    list: [{ id: A, preview: "alpha" }, { id: B, preview: "beta" }],
    conversations: { [A]: conversation(A, { messages: [{ role: "assistant", text: "From A." }] }), [B]: conversation(B, { messages: [{ role: "assistant", text: "From B." }] }) },
  });
  const slow = deferred();
  g.state.holdRead[A] = () => slow.answer();
  const user = await open();
  await screen.findByText("Opening conversation…");
  await user.click(history().getByRole("button", { name: "beta" }));
  await screen.findByText("From B.");
  expect(screen.queryByText("Opening conversation…")).toBeNull();
  slow.release(await json(200, conversation(A, { messages: [{ role: "assistant", text: "From A." }] })));
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByText("From A.")).toBeNull();
  expect(screen.getByText("From B.")).toBeTruthy();
  await user.type(box(), "to beta");
  await user.click(sendButton());
  await waitFor(() => expect(g.of("POST", /messages$/)).toHaveLength(1));
  expect(g.of("POST", /messages$/)[0]!.path).toBe(`/conversations/${B}/messages`);
});

test("F7-02: a send attempted while navigation is pending goes nowhere, and a later one goes to the chosen conversation", async () => {
  const g = genie({
    list: [{ id: A, preview: "alpha" }, { id: B, preview: "beta" }],
    conversations: { [A]: conversation(A, { messages: [{ role: "assistant", text: "From A." }] }), [B]: conversation(B, { messages: [{ role: "assistant", text: "From B." }] }) },
  });
  const user = await open();
  await screen.findByText("From A.");
  const slow = deferred();
  g.state.holdRead[B] = () => slow.answer();
  await user.click(history().getByRole("button", { name: "beta" }));
  await screen.findByText("Opening conversation…");
  // Neither the button nor the Enter key may send to A while B is on its way.
  await user.type(box(), "hello{Enter}");
  expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
  expect(g.of("POST", /messages$/)).toHaveLength(0);

  slow.release(await json(200, conversation(B, { messages: [{ role: "assistant", text: "From B." }] })));
  await screen.findByText("From B.");
  await waitFor(() => expect((sendButton() as HTMLButtonElement).disabled).toBe(false));
  await user.click(sendButton());
  await waitFor(() => expect(g.of("POST", /messages$/)).toHaveLength(1));
  expect(g.of("POST", /messages$/)[0]!.path).toBe(`/conversations/${B}/messages`);
});

// ---------------------------------------------------------------- F7-03

test("F7-03: the recovery button says it may complete the order that was already approved", async () => {
  const approval = { approvalId: APPROVAL, status: "UNCERTAIN", challenge: CHALLENGE, step: 1, requiresSecondApproval: false, preview: { restaurant: { id: "R1", name: "Spice Room" }, items: [{ name: "Idli", quantity: 2, lineTotal: 200 }], total: 200, address: "12 MG Road" } };
  genie({ list: [{ id: A, preview: "order" }], conversations: { [A]: conversation(A, { approval }) } });
  await open();
  await screen.findByRole("button", { name: "Check and complete this order" });
  expect(screen.queryByRole("button", { name: "Check this order" })).toBeNull();
  expect(screen.getByText(/place the order you already approved/)).toBeTruthy();
});

// ---------------------------------------------------------------- F7-04

test("F7-04: a late Check conversation answer cannot clear the notice or sending state of the conversation now open", async () => {
  const g = genie();
  let call = 0;
  const hold = deferred();
  g.state.send = () => {
    call++;
    return call === 1 ? sse([["tool_start", { tool: "add_to_cart" }]], "error") : hold.answer();
  };
  g.state.conversations[NEW] = conversation(NEW);
  const user = await open();
  await user.type(await screen.findByRole("textbox", { name: "Message Genie" }), "add idli");
  await user.click(screen.getByRole("button", { name: "Send" }));
  await screen.findByText(/connection dropped/);

  const slow = deferred();
  g.state.holdRead[NEW] = () => slow.answer();
  await user.click(screen.getByRole("button", { name: "Check conversation" }));
  await screen.findByText("Checking…");
  await user.click(history().getByRole("button", { name: "New chat" }));
  await user.type(box(), "second");
  await user.click(screen.getByRole("button", { name: "Send" }));
  await screen.findByRole("button", { name: "Sending…" });

  slow.release(await json(200, conversation(NEW)));
  await new Promise((r) => setTimeout(r, 20));
  // The current conversation is still sending; the stale check did not reset it.
  expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
  expect(screen.getByText("Genie is thinking…")).toBeTruthy();
  hold.release(await sse([["complete", { stopReason: "STOP" }]]));
});
