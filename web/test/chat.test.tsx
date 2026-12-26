import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { App } from "../src/App";
import { deferred, json, shop } from "./shop";

const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const C1 = uuid(1);
const C2 = uuid(2);
const APPROVAL = uuid(50);
const CHALLENGE = uuid(60);
const CHALLENGE2 = uuid(61);
const PROPOSAL = uuid(70);
const ORDER = uuid(80);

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

const approvalView = (status: string, extra: Record<string, unknown> = {}) => ({
  approvalId: APPROVAL,
  status,
  requiresSecondApproval: false,
  preview: { restaurant: { id: "R1", name: "Spice Room" }, items: [{ dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 }], total: 200, address: "12 MG Road" },
  ...extra,
});

/** The shop's own routes, plus a stand-in for the chat API that records what was asked of it. */
function genie(start: { list?: Array<{ id: string; preview: string }>; conversations?: Record<string, unknown> } = {}) {
  const server = shop();
  const base = globalThis.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
  const state = {
    list: start.list ?? [],
    conversations: start.conversations ?? ({} as Record<string, unknown>),
    send: (() => sse([["complete", { stopReason: "STOP" }]])) as (body: any) => Promise<Response>,
    approve: (() => json(200, { approval: approvalView("PLACED", { orderId: ORDER }) })) as (body: any) => Promise<Response>,
    proposal: (() => json(200, { proposal: { proposalId: PROPOSAL, status: "CONFIRMED", kind: "update", items: [] } })) as (body: any) => Promise<Response>,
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
    if (path === "/conversations" && method === "POST") return json(201, { conversationId: C2 });
    const messages = /^\/conversations\/([^/]+)\/messages$/.exec(path);
    if (messages && method === "POST") return state.send(body);
    const read = /^\/conversations\/([^/]+)$/.exec(path);
    if (read && method === "GET") return state.conversations[read[1]!] ? json(200, state.conversations[read[1]!]) : json(404, { error: "NOT_FOUND" });
    if (/\/approvals\//.test(path)) return state.approve(body);
    if (/\/cart-proposals\//.test(path)) return state.proposal(body);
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
const type = async (user: ReturnType<typeof userEvent.setup>, text: string) => {
  await user.type(await screen.findByRole("textbox", { name: "Message Genie" }), text);
  await user.click(screen.getByRole("button", { name: "Send" }));
};

test("a signed-out visitor is sent to sign in and the chat API is never called", async () => {
  const g = genie();
  g.server.state.session = false;
  await open();
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(g.chat).toHaveLength(0);
});

test("with no history the page offers example prompts and says there are no conversations", async () => {
  const g = genie();
  await open();
  await screen.findByRole("heading", { name: "What are you hungry for?" });
  await screen.findByText("No conversations yet.");
  expect(screen.getAllByRole("button").filter((b) => /under ₹400/.test(b.textContent ?? ""))).toHaveLength(1);
  // Nothing is created until the user says something.
  expect(g.of("POST", /^\/conversations$/)).toHaveLength(0);
});

test("the newest conversation is resumed, history lists previews, and another can be opened", async () => {
  const g = genie({
    list: [{ id: C1, preview: "paneer for dinner" }, { id: C2, preview: "what is in my cart" }],
    conversations: {
      [C1]: conversation(C1, { messages: [{ role: "user", text: "paneer for dinner" }, { role: "assistant", text: "Here are three paneer dishes." }] }),
      [C2]: conversation(C2, { messages: [{ role: "user", text: "what is in my cart" }, { role: "assistant", text: "Your cart is empty." }] }),
    },
  });
  const user = await open();
  await screen.findByText("Here are three paneer dishes.");
  const history = within(screen.getByRole("complementary", { name: "Conversations" }));
  await user.click(history.getByRole("button", { name: "what is in my cart" }));
  await screen.findByText("Your cart is empty.");
  expect(screen.queryByText("Here are three paneer dishes.")).toBeNull();
  await user.click(history.getByRole("button", { name: "New chat" }));
  await screen.findByRole("heading", { name: "What are you hungry for?" });
});

test("a new conversation streams tool activity and the server's reply, then reloads what was saved", async () => {
  const g = genie();
  const release = deferred();
  g.state.send = () => release.answer();
  const user = await open();
  await screen.findByRole("heading", { name: "What are you hungry for?" });
  await type(user, "find biryani");

  await screen.findByText("find biryani");
  expect(await screen.findByText("Genie is thinking…")).toBeTruthy();
  expect(g.of("POST", /^\/conversations$/)).toHaveLength(1);

  g.state.conversations[C2] = conversation(C2, { messages: [{ role: "user", text: "find biryani" }, { role: "assistant", text: "Try the Dum Biryani." }] });
  release.release(
    await sse([
      ["tool_start", { tool: "search_restaurants" }],
      ["tool_result", { tool: "search_restaurants", ok: true, result: {} }],
      ["message_delta", { text: "Try the Dum Biryani.", source: "server" }],
      ["complete", { stopReason: "STOP" }],
    ]),
  );
  await screen.findByText("Try the Dum Biryani.");
  await waitFor(() => expect(g.of("GET", /^\/conversations\/[^/]+$/)).not.toHaveLength(0));
  const sent = g.of("POST", /messages$/);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.body.message).toBe("find biryani");
  expect(sent[0]!.body.messageId).toMatch(/^[0-9a-f-]{36}$/);
});

test("tool activity is shown while Genie works", async () => {
  const g = genie();
  let release!: () => void;
  const encoder = new TextEncoder();
  g.state.send = () =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`event: tool_start\ndata: ${JSON.stringify({ tool: "search_restaurants" })}\n\n`));
            release = () => controller.close();
          },
        }),
        { status: 200 },
      ),
    );
  const user = await open();
  await type(user, "hello");
  const activity = await screen.findByRole("list", { name: "Genie’s activity" });
  expect(within(activity).getByText("Searching restaurants…")).toBeTruthy();
  release();
});

test("a dropped stream is not replayed: one message is sent, and the user is told to check", async () => {
  const g = genie();
  g.state.send = () => sse([["tool_start", { tool: "add_to_cart" }]], "error");
  g.state.conversations[C2] = conversation(C2, { messages: [{ role: "user", text: "add idli" }, { role: "assistant", text: "Added." }] });
  const user = await open();
  await type(user, "add idli");

  const alert = await screen.findByText(/connection dropped/);
  expect(alert.textContent).toMatch(/not sent again/);
  expect(g.of("POST", /messages$/)).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Check conversation" }));
  await screen.findByText("Added.");
  expect(g.of("POST", /messages$/)).toHaveLength(1);
});

test("an error event from the server is shown and nothing is invented", async () => {
  const g = genie();
  g.state.send = () => sse([["error", { code: "PERSISTENCE_FAILED" }]]);
  g.state.conversations[C2] = conversation(C2);
  const user = await open();
  await type(user, "hi");
  await screen.findByText(/couldn’t be saved/);
  expect(screen.queryByText(/Genie:/)).toBeNull();
});

test("a refused message gives the text back and says why", async () => {
  const g = genie();
  g.state.send = () => json(409, { error: "TURN_IN_PROGRESS" });
  const user = await open();
  await type(user, "second try");
  await screen.findByText(/still working on your previous message/);
  expect((screen.getByRole("textbox", { name: "Message Genie" }) as HTMLTextAreaElement).value).toBe("second try");
});

test("a cart change waits for Confirm or Keep, and the cart is only said to change once the server says so", async () => {
  const proposal = { proposalId: PROPOSAL, status: "PENDING", kind: "replace", restaurant: { id: "R2", name: "Dum House" }, items: [{ dishId: "D3", name: "Biryani", quantity: 1, unitPrice: 300, lineTotal: 300 }], total: 300, current: { restaurant: { id: "R1", name: "Spice Room" }, items: [{ dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 }], total: 200 } };
  const g = genie({ list: [{ id: C1, preview: "swap" }], conversations: { [C1]: conversation(C1, { messages: [{ role: "user", text: "swap" }], cartProposal: proposal }) } });
  const wait = deferred();
  g.state.proposal = () => wait.answer();
  const user = await open();
  const card = within(await screen.findByRole("region", { name: "Cart change" }));
  expect(card.getByText("Replace your cart?")).toBeTruthy();
  expect(card.getByText("1 × Biryani")).toBeTruthy();
  await user.click(card.getByRole("button", { name: "Confirm change" }));
  expect(g.of("POST", /cart-proposals/)[0]!.body).toEqual({ decision: "confirm" });
  expect(screen.queryByText("Your cart was changed.")).toBeNull();
  wait.release(await json(200, { proposal: { ...proposal, status: "CONFIRMED" }, cart: {} }));
  await screen.findByText("Your cart was changed.");
});

test("Keep sends keep and leaves the cart alone", async () => {
  const proposal = { proposalId: PROPOSAL, status: "PENDING", kind: "clear", items: [], total: 0, current: null };
  const g = genie({ list: [{ id: C1, preview: "clear" }], conversations: { [C1]: conversation(C1, { cartProposal: proposal }) } });
  g.state.proposal = () => json(200, { proposal: { ...proposal, status: "KEPT" } });
  const user = await open();
  await user.click(await screen.findByRole("button", { name: "Keep my cart" }));
  await screen.findByText("Your cart was kept as it was.");
  expect(g.of("POST", /cart-proposals/)[0]!.body).toEqual({ decision: "keep" });
});

test("a high-value order needs two approvals, each quoting the server's challenge, and success shows only after the server reports it", async () => {
  const first = approvalView("PENDING", { challenge: CHALLENGE, step: 1, requiresSecondApproval: true });
  const g = genie({ list: [{ id: C1, preview: "order" }], conversations: { [C1]: conversation(C1, { approval: first }) } });
  const answers = [
    () => json(200, { approval: approvalView("AWAITING_SECOND", { challenge: CHALLENGE2, step: 2, requiresSecondApproval: true }) }),
    () => json(200, { approval: approvalView("PLACED", { orderId: ORDER, requiresSecondApproval: true }) }),
  ];
  g.state.approve = () => answers.shift()!();
  const user = await open();
  const card = () => within(screen.getByRole("region", { name: "Order approval" }));
  await screen.findByRole("region", { name: "Order approval" });
  expect(card().getByText("Total").nextSibling?.textContent).toBe("₹200");
  expect(screen.queryByText(/Order placed/)).toBeNull();

  await user.click(card().getByRole("button", { name: "Approve" }));
  await screen.findByText("Confirm this high-value order");
  expect(screen.queryByText(/Order placed/)).toBeNull();
  await user.click(card().getByRole("button", { name: "Confirm and place order" }));
  await screen.findByText(/Order placed/);

  const posts = g.of("POST", /approvals/);
  expect(posts.map((p) => p.body)).toEqual([
    { decision: "approve", challenge: CHALLENGE },
    { decision: "approve", challenge: CHALLENGE2 },
  ]);
  expect(card().getByRole("link", { name: "View your order" }).getAttribute("href")).toBe(`#/orders/${ORDER}`);
});

test("declining an order sends reject and claims nothing was placed", async () => {
  const first = approvalView("PENDING", { challenge: CHALLENGE, step: 1 });
  const g = genie({ list: [{ id: C1, preview: "order" }], conversations: { [C1]: conversation(C1, { approval: first }) } });
  g.state.approve = () => json(200, { approval: approvalView("REJECTED") });
  const user = await open();
  await user.click(await screen.findByRole("button", { name: "Decline" }));
  await screen.findByText(/Nothing was placed/);
  expect(g.of("POST", /approvals/)[0]!.body.decision).toBe("reject");
});

test("a lost answer to an approval is looked up, never repeated: no second placement is attempted", async () => {
  const first = approvalView("PENDING", { challenge: CHALLENGE, step: 1 });
  const g = genie({ list: [{ id: C1, preview: "order" }], conversations: { [C1]: conversation(C1, { approval: first }) } });
  // The order goes through at the shop, but the answer is lost on the way back.
  g.state.approve = () => {
    g.state.conversations[C1] = conversation(C1, { approval: approvalView("UNCERTAIN", { challenge: CHALLENGE2 }) });
    return Promise.reject(new TypeError("network"));
  };
  const user = await open();
  await user.click(await screen.findByRole("button", { name: "Approve and place order" }));

  // The server's own record is what the card shows next: the order may or may not exist.
  await screen.findByText(/couldn’t confirm whether this order went through/);
  expect(screen.queryByText(/Order placed/)).toBeNull();
  expect(g.of("POST", /approvals/)).toHaveLength(1);

  // Only the user's own, explicit check goes back to the server, and it quotes the server's challenge.
  g.state.approve = () => json(200, { approval: approvalView("PLACED", { orderId: ORDER }) });
  await user.click(screen.getByRole("button", { name: "Check and complete this order" }));
  await screen.findByText(/Order placed/);
  expect(g.of("POST", /approvals/).map((p) => p.body.challenge)).toEqual([CHALLENGE, CHALLENGE2]);
});

test("switching to another conversation drops the first one's pending decision and late answers", async () => {
  const first = approvalView("PENDING", { challenge: CHALLENGE, step: 1 });
  const g = genie({
    list: [{ id: C1, preview: "order" }, { id: C2, preview: "other" }],
    conversations: { [C1]: conversation(C1, { approval: first }), [C2]: conversation(C2, { messages: [{ role: "assistant", text: "Nothing pending here." }] }) },
  });
  const user = await open();
  await screen.findByRole("region", { name: "Order approval" });
  await user.click(within(screen.getByRole("complementary", { name: "Conversations" })).getByRole("button", { name: "other" }));
  await screen.findByText("Nothing pending here.");
  expect(screen.queryByRole("region", { name: "Order approval" })).toBeNull();
});

test("a question asked on the home page is sent once, as soon as Genie opens, and then forgotten", async () => {
  const g = genie({ list: [{ id: C1, preview: "older" }], conversations: { [C1]: conversation(C1) } });
  sessionStorage.setItem("twiggy-genie-draft", "find biryani");
  await open();
  await waitFor(() => expect(g.of("POST", /\/messages$/)).toHaveLength(1));
  expect(g.of("POST", /\/messages$/)[0]!.body.message).toBe("find biryani");
  expect(sessionStorage.getItem("twiggy-genie-draft")).toBeNull();
  // No second send, and nothing placed: only the existing confirmation flow can do that.
  await new Promise((r) => setTimeout(r, 50));
  expect(g.of("POST", /\/messages$/)).toHaveLength(1);
  expect(g.of("POST", /\/approvals\//)).toHaveLength(0);
});

test("with nothing waiting, opening Genie sends nothing", async () => {
  const g = genie();
  sessionStorage.removeItem("twiggy-genie-draft");
  await open();
  await screen.findByRole("heading", { name: "What are you hungry for?" });
  expect(g.of("POST", /\/messages$/)).toHaveLength(0);
});

const BIRYANI = { dishId: "D3", name: "Biryani", price: 300, rating: 4.6, vegType: "nonveg", restaurantId: "R2", restaurantName: "Dum House" };

test("dishes Genie lists appear as cards with real actions, readable text and no raw IDs", async () => {
  const g = genie();
  g.state.send = () =>
    sse([
      ["suggestions", { items: [BIRYANI] }],
      ["message_delta", { text: "Here are the best matches:\n1. Biryani, Dum House, ₹300, ★4.6\n" }],
      ["complete", { stopReason: "STOP" }],
    ]);
  g.state.conversations[C2] = conversation(C2, { messages: [{ role: "user", text: "biryani" }, { role: "assistant", text: "Here are the best matches:\n1. Biryani, Dum House, ₹300, ★4.6\n", suggestions: [BIRYANI] }] });
  const user = await open();
  await type(user, "biryani");

  const cards = await screen.findByRole("list", { name: "Dishes Genie found" });
  const item = within(cards).getByText("Biryani").closest("li")!;
  expect(item.textContent).toContain("Dum House");
  expect(item.textContent).toContain("₹300");
  expect(item.textContent).not.toContain("D3");
  expect(within(item).getByRole("link", { name: "View menu" }).getAttribute("href")).toBe("#/restaurants/R2");

  // Adding goes through the shop's own cart request; "Added" appears only once the server's cart has it.
  await user.click(within(item).getByRole("button", { name: "Add to cart" }));
  await within(item).findByRole("button", { name: "Added ✓" });
  expect(g.server.state.cart.lines).toEqual({ D3: 1 });
});

test("a refused add is said plainly on the card, and the card never claims success", async () => {
  const g = genie();
  g.server.state.blocked = { D3: "DIET_BLOCKED" };
  g.state.send = () => sse([["suggestions", { items: [BIRYANI] }], ["message_delta", { text: "Here are the best matches:\n1. Biryani" }], ["complete", { stopReason: "STOP" }]]);
  g.state.conversations[C2] = conversation(C2, { messages: [{ role: "user", text: "biryani" }, { role: "assistant", text: "Here are the best matches:\n1. Biryani", suggestions: [BIRYANI] }] });
  const user = await open();
  await type(user, "biryani");
  const item = (await screen.findByText("Dum House", { exact: false })).closest("li")!;
  await user.click(within(item).getByRole("button", { name: "Add to cart" }));
  await within(item).findByRole("alert");
  expect(within(item).queryByRole("button", { name: "Added ✓" })).toBeNull();
  expect(g.server.state.cart.lines).toEqual({});
});

test("a stored conversation brings its dish cards back", async () => {
  genie({
    list: [{ id: C1, preview: "biryani" }],
    conversations: { [C1]: conversation(C1, { messages: [{ role: "user", text: "biryani" }, { role: "assistant", text: "Here are the best matches:\n1. Biryani", suggestions: [BIRYANI] }] }) },
  });
  await open();
  const cards = await screen.findByRole("list", { name: "Dishes Genie found" });
  expect(within(cards).getAllByRole("listitem")).toHaveLength(1);
});

test("repeated successful tool steps are shown once with a count, and a failure is never folded away", async () => {
  const { groupTools } = await import("../src/chat/toolLabels");
  const step = (key: number, tool: string, state: "running" | "ok" | "failed") => ({ key, tool, state });
  const grouped = groupTools([step(0, "search_restaurants", "ok"), step(1, "search_restaurants", "ok"), step(2, "search_restaurants", "failed"), step(3, "add_to_cart", "ok")]);
  expect(grouped.map((g) => [g.tool, g.state, g.count])).toEqual([["search_restaurants", "ok", 2], ["search_restaurants", "failed", 1], ["add_to_cart", "ok", 1]]);
});

test("a finished search with no matches is not shown as a successful match", async () => {
  const g = genie();
  const release = deferred();
  g.state.send = () => release.answer();
  const user = await open();
  await screen.findByRole("heading", { name: "What are you hungry for?" });
  await type(user, "veg biryani under 300");
  release.release(
    await sse([
      ["tool_start", { tool: "search_restaurants" }],
      ["tool_result", { tool: "search_restaurants", ok: true, result: { restaurants: [] } }],
      ["message_delta", { text: "I found no dishes in the catalog that match in Bengaluru.", source: "server" }],
      ["complete", { stopReason: "STOP" }],
    ]),
  );
  const activity = await screen.findByRole("list", { name: "Genie’s activity" });
  expect(within(activity).getByText("Searching restaurants — no matches")).toBeTruthy();
  expect(within(activity).queryByText(/✓/)).toBeNull();
});

test("the Live Cart reloads as soon as Genie's cart step finishes, not only when the turn ends", async () => {
  const g = genie();
  let release!: () => void;
  const encoder = new TextEncoder();
  g.state.send = () =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`event: tool_start\ndata: ${JSON.stringify({ tool: "add_to_cart" })}\n\n`));
            controller.enqueue(encoder.encode(`event: tool_result\ndata: ${JSON.stringify({ tool: "add_to_cart", ok: true, result: {} })}\n\n`));
            release = () => controller.close();
          },
        }),
        { status: 200 },
      ),
    );
  const user = await open();
  await screen.findByRole("heading", { name: "What are you hungry for?" });
  const before = g.server.of("GET", "/cart").length;
  await type(user, "add one idli");
  await waitFor(() => expect(g.server.of("GET", "/cart").length).toBeGreaterThan(before));
  expect(screen.getByRole("list", { name: "Genie’s activity" })).toBeTruthy(); // the turn is still running
  release();
});
