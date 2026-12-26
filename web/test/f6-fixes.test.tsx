import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { App } from "../src/App";
import { clearPendingFor, readPending, savePending } from "../src/checkout/pending";
import { isUncertain, markUncertain } from "../src/orders/uncertain";
import { json, orderUuid, shop } from "./shop";

const ID = "00000000-0000-4000-9000-000000000002";
const DAY = 24 * 3600_000;
const open = (hash: string) => (window.location.hash = hash);
const doubt = /couldn’t confirm whether your order was cancelled/;

// ------------------------------------------------------------ C1, C5, R1, R2: the stores

test("an unresolved cancellation never ages out, and is never evicted to make room", () => {
  markUncertain("asha@example.com", ID);
  const raw = JSON.parse(window.sessionStorage.getItem("twiggy.uncertainCancellations")!);
  raw[0].sentAt = Date.now() - 400 * DAY;
  window.sessionStorage.setItem("twiggy.uncertainCancellations", JSON.stringify(raw));
  for (let i = 0; i < 40; i++) markUncertain("asha@example.com", orderUuid(100 + i));
  expect(isUncertain("asha@example.com", ID)).toBe(true);
  expect(isUncertain("asha@example.com", orderUuid(139))).toBe(true);
  expect(JSON.parse(window.sessionStorage.getItem("twiggy.uncertainCancellations")!)).toHaveLength(41);
});

test("a pending placement never ages out", () => {
  savePending({ confirmationId: "conf-1", owner: "asha@example.com", sentAt: Date.now() - 400 * DAY });
  expect(readPending("asha@example.com")?.confirmationId).toBe("conf-1");
});

test("pending placements are scoped to their owner: foreign reads and writes leave them alone", () => {
  savePending({ confirmationId: "conf-a", owner: "asha@example.com", sentAt: 1 });
  expect(readPending("ravi@example.com")).toBeNull();
  expect(readPending(null)).toBeNull();
  savePending({ confirmationId: "conf-r", owner: "ravi@example.com", sentAt: 2 });
  expect(readPending("asha@example.com")?.confirmationId).toBe("conf-a"); // not overwritten
  clearPendingFor("conf-a", "ravi@example.com"); // right confirmation, wrong owner
  clearPendingFor("conf-r", "asha@example.com"); // right owner of another record, wrong confirmation
  expect(readPending("asha@example.com")?.confirmationId).toBe("conf-a");
  expect(readPending("ravi@example.com")?.confirmationId).toBe("conf-r");
  clearPendingFor("conf-a", "asha@example.com");
  expect(readPending("asha@example.com")).toBeNull();
  expect(readPending("ravi@example.com")?.confirmationId).toBe("conf-r");
});

// ------------------------------------------------------------ C3: a cancel answer must say CANCELLED

test.each(["PLACED", "ACCEPTED", "PREPARING"])("a cancel answer with status %s is not a cancellation: it is left in doubt", async (status) => {
  const server = shop();
  const at = new Date().toISOString();
  const item = { dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 };
  const order = { orderId: ID, restaurant: { id: "R1", name: "Spice Room" }, status: "PREPARING", items: [item], total: 200, etaMinutes: 40, address: "12 Lake Rd", placedAt: at, timeline: [{ status: "PLACED", at }] };
  server.state.orders = [order];
  open(`#/orders/${ID}`);
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });
  server.next(`POST /orders/${ID}/cancel`, () => Promise.resolve(json(200, { order: { ...order, status } })));
  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel order" }));
  await screen.findByText(doubt);
  expect(isUncertain("asha@example.com", ID)).toBe(true);
  expect(screen.queryByText("Your order was cancelled.", { selector: ".notice" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
});

// ------------------------------------------------------------ V1: high totals must ask for the second agreement

async function review(total: number, extra: boolean) {
  const server = shop();
  (server.state.profile as Record<string, unknown>).address = "12 Lake Rd";
  server.fill({ D1: 2, D2: 1 });
  server.state.totalOverride = total;
  server.state.extraOverride = extra;
  open("#/checkout");
  render(<App />);
  return server;
}
const rejected = () => screen.findByText(/Something went wrong on our side. Nothing was ordered./);
const posts = (server: ReturnType<typeof shop>) => server.of("POST", "/orders");

test.each([
  [2000, false],
  [2001, true],
])("a review of %i with requiresExtraConfirmation=%s is accepted", async (total, extra) => {
  const server = await review(total, extra);
  await screen.findByRole("checkbox", { name: /I’ve checked the items/ });
  expect(posts(server)).toHaveLength(0);
});

test("a review of 2001 that does not require the extra confirmation is rejected, and nothing is placed", async () => {
  const server = await review(2001, false);
  await rejected();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Place order/ })).toBeNull();
  expect(posts(server)).toHaveLength(0);
});

// ------------------------------------------------------------ S1: another tab signs in or out

test("a sign-in or sign-out in another tab invalidates this tab's identity and revalidates it with the server", async () => {
  const server = shop();
  open("#/profile");
  render(<App />);
  await screen.findByText("asha@example.com");
  const before = server.of("GET", "/auth/me").length;

  server.state.session = false; // the other tab signed out
  const other = new BroadcastChannel("twiggy.auth");
  other.postMessage({ type: "auth-changed" });
  await waitFor(() => expect(server.of("GET", "/auth/me").length).toBe(before + 1));
  await screen.findByRole("heading", { name: "Welcome back" }); // protected state is gone
  expect(screen.queryByText("asha@example.com")).toBeNull();

  server.state.session = true; // and in again
  other.postMessage({ type: "auth-changed" });
  await waitFor(() => expect(server.of("GET", "/auth/me").length).toBe(before + 2));
  other.close();
});

test("signing in or out announces only a bare signal, with no credentials", async () => {
  const server = shop({ session: false });
  const heard: unknown[] = [];
  const other = new BroadcastChannel("twiggy.auth");
  other.onmessage = (e) => heard.push(e.data);
  server.next("POST /auth/login", () => Promise.resolve(json(200, { user: { email: "asha@example.com", createdAt: "2026-01-05T10:00:00Z" } })));
  open("#/signin");
  render(<App />);
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Email"), "asha@example.com");
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(heard).toHaveLength(1));
  expect(heard[0]).toEqual({ type: "auth-changed" });
  other.close();
});

// ------------------------------------------------------------ acceptance: integer paise, fail closed

import { parsePreview } from "../src/api/orders";

const previewBody = (total: number, flag: unknown) => ({
  confirmationId: "c", restaurant: { id: "R1", name: "Spice Room" }, items: [{ dishId: "D1", name: "Idli", quantity: 1, unitPrice: total, lineTotal: total }],
  total, etaMinutes: 40, address: null, expiresAt: new Date().toISOString(), requiresExtraConfirmation: flag,
  effectiveRestrictions: { diet: null, allergens: [], maxTotal: null },
});

test("totals are compared in integer paise, and a bad flag fails closed", () => {
  expect(() => parsePreview(previewBody(2000, false))).not.toThrow(); // exactly ₹2,000
  expect(() => parsePreview(previewBody(2000.004, false))).not.toThrow(); // rounds to 200000 paise
  expect(() => parsePreview(previewBody(2000.01, false))).toThrow(); // 200001 paise
  expect(() => parsePreview(previewBody(2000.01, true))).not.toThrow();
  for (const flag of [undefined, null, "true", 1, "false", {}]) expect(() => parsePreview(previewBody(100, flag))).toThrow();
  const { requiresExtraConfirmation: _omit, ...missing } = previewBody(100, true);
  expect(() => parsePreview(missing)).toThrow();
});

// ------------------------------------------------------------ acceptance: only the server's own answer ends the doubt

test("an uncoded 4xx to a cancellation (a proxy, not the server) keeps the doubt", async () => {
  const server = shop();
  const at = new Date().toISOString();
  const item = { dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 };
  server.state.orders = [{ orderId: ID, restaurant: { id: "R1", name: "Spice Room" }, status: "PREPARING", items: [item], total: 200, etaMinutes: 40, address: "12 Lake Rd", placedAt: at, timeline: [{ status: "PLACED", at }] }];
  open(`#/orders/${ID}`);
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });
  server.next(`POST /orders/${ID}/cancel`, () => Promise.resolve(new Response("<html>Bad gateway page</html>", { status: 404, headers: { "content-type": "text/html" } })));
  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel order" }));
  await screen.findByText(doubt);
  expect(isUncertain("asha@example.com", ID)).toBe(true);
});

test("an uncoded 4xx to a placement keeps the pending record and offers recovery, not a refusal", async () => {
  const server = shop();
  (server.state.profile as Record<string, unknown>).address = "12 Lake Rd";
  server.fill({ D1: 2, D2: 1 });
  open("#/checkout");
  render(<App />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("checkbox", { name: /I’ve checked the items/ }));
  server.next("POST /orders", () => Promise.resolve(new Response("nope", { status: 404, headers: { "content-type": "text/plain" } })));
  await user.click(screen.getByRole("button", { name: /^Place order/ }));
  await screen.findByText(/couldn’t confirm whether your order was placed/);
  expect(readPending("asha@example.com")?.confirmationId).toBe("conf-1");
});

// ------------------------------------------------------------ acceptance: switching accounts, stale answers, no loops

test("switching accounts in another tab never touches the first account's records", async () => {
  const server = shop();
  savePending({ confirmationId: "conf-a", owner: "asha@example.com", sentAt: 1 });
  markUncertain("asha@example.com", ID);
  open("#/profile");
  render(<App />);
  await screen.findByText("asha@example.com");
  server.next("GET /auth/me", () => Promise.resolve(json(200, { user: { email: "ravi@example.com", createdAt: "2026-01-05T10:00:00Z" } })));
  new BroadcastChannel("twiggy.auth").postMessage({ type: "auth-changed" });
  await screen.findByText("ravi@example.com");
  expect(readPending("ravi@example.com")).toBeNull();
  expect(isUncertain("ravi@example.com", ID)).toBe(false);
  expect(readPending("asha@example.com")?.confirmationId).toBe("conf-a");
  expect(isUncertain("asha@example.com", ID)).toBe(true);
});

test("an identity check already in flight when the signal arrives is ignored, and the signal is not rebroadcast", async () => {
  const server = shop();
  open("#/profile");
  let release!: (r: Response) => void;
  server.next("GET /auth/me", () => new Promise<Response>((r) => (release = r))); // the first check, still out
  render(<App />);
  await waitFor(() => expect(release).toBeTypeOf("function"));
  const heard: unknown[] = [];
  const tab = new BroadcastChannel("twiggy.auth");
  tab.onmessage = (e) => heard.push(e.data);
  const staleAnswer = release;
  server.next("GET /auth/me", () => Promise.resolve(json(200, { user: { email: "ravi@example.com", createdAt: "2026-01-05T10:00:00Z" } })));
  tab.postMessage({ type: "auth-changed" }); // delivered to the app, not to this channel
  await screen.findByText("ravi@example.com");
  void json(200, { user: { email: "asha@example.com", createdAt: "2026-01-05T10:00:00Z" } }).then(staleAnswer); // the old identity answers late
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.getByText("ravi@example.com")).toBeTruthy();
  expect(screen.queryByText("asha@example.com")).toBeNull();
  expect(heard).toEqual([]); // receiving a signal sends none
  tab.close();
});
