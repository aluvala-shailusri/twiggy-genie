import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { App } from "../src/App";
import { clearPendingFor, readAllPending, readPending, savePending } from "../src/checkout/pending";
import { isUncertain, markUncertain } from "../src/orders/uncertain";
import { json, shop } from "./shop";

const ID = "00000000-0000-4000-9000-000000000002";
const me = (email: string) => json(200, { user: { email, createdAt: "2026-01-05T10:00:00Z" } });
const doubt = /couldn’t confirm whether your order was cancelled/;

// ------------------------------------------------------------ R2
test("R2: saving B keeps A; both survive a reload; clearing one leaves the other; accounts stay apart", () => {
  savePending({ confirmationId: "conf-A", owner: "asha@example.com", sentAt: 1 });
  savePending({ confirmationId: "conf-B", owner: "asha@example.com", sentAt: 2 });
  savePending({ confirmationId: "conf-R", owner: "ravi@example.com", sentAt: 3 });
  // "reload": nothing is held in memory, only sessionStorage is read.
  expect(readAllPending("asha@example.com").map((r) => r.confirmationId)).toEqual(["conf-A", "conf-B"]);
  expect(readAllPending("ravi@example.com").map((r) => r.confirmationId)).toEqual(["conf-R"]);
  clearPendingFor("conf-A", "asha@example.com");
  expect(readAllPending("asha@example.com").map((r) => r.confirmationId)).toEqual(["conf-B"]);
  expect(readPending("ravi@example.com")?.confirmationId).toBe("conf-R");
  expect(readAllPending(null)).toEqual([]);
});

// ------------------------------------------------------------ C1
const order = () => {
  const at = new Date().toISOString();
  const item = { dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 };
  return { orderId: ID, restaurant: { id: "R1", name: "Spice Room" }, status: "PREPARING", items: [item], total: 200, etaMinutes: 40, address: "12 Lake Rd", placedAt: at, timeline: [{ status: "PLACED", at }] };
};

test.each([
  ["a 429", () => json(429, { error: "RATE_LIMITED" })],
  ["a generic coded refusal", () => json(400, { error: "VALIDATION_FAILED" })],
])("C1: %s does not clear an earlier unresolved cancellation, and nothing is resent", async (_n, answer) => {
  const server = shop();
  server.state.orders = [order()];
  window.location.hash = `#/orders/${ID}`;
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });
  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  const dialog = screen.getByRole("alertdialog");
  markUncertain("asha@example.com", ID); // an earlier attempt whose outcome is unknown
  server.next(`POST /orders/${ID}/cancel`, () => Promise.resolve(answer()));
  await user.click(within(dialog).getByRole("button", { name: "Cancel order" }));
  await screen.findByText(doubt);
  expect(isUncertain("asha@example.com", ID)).toBe(true);
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
  expect(server.of("POST", `/orders/${ID}/cancel`)).toHaveLength(1); // only the one the person made
});

// ------------------------------------------------------------ S1
test("S1: a sign-in answered after a cross-tab identity change cannot restore the old account", async () => {
  const server = shop({ session: false });
  let release!: () => void;
  server.next("POST /auth/login", () => new Promise<Response>((r) => (release = () => void me("asha@example.com").then(r))));
  window.location.hash = "#/signin";
  render(<App />);
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Email"), "asha@example.com");
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(release).toBeTypeOf("function"));
  server.state.session = true; // the other tab signed in as someone else
  server.next("GET /auth/me", () => me("ravi@example.com"));
  const heard: unknown[] = [];
  const tab = new BroadcastChannel("twiggy.auth");
  tab.onmessage = (e) => heard.push(e.data);
  tab.postMessage({ type: "auth-changed" });
  await waitFor(() => expect(server.of("GET", "/auth/me").length).toBeGreaterThan(0));
  window.location.hash = "#/profile";
  await screen.findByText("ravi@example.com");
  release(); // the earlier sign-in finally answers
  await new Promise((r) => setTimeout(r, 50));
  window.location.hash = "#/profile";
  expect(await screen.findByText("ravi@example.com")).toBeTruthy();
  expect(screen.queryByText("asha@example.com")).toBeNull();
  expect(heard).toEqual([]); // the stale answer announces nothing
  tab.close();
});

test("S1: a sign-out answered after a cross-tab identity change does not sign the new account out", async () => {
  const server = shop();
  window.location.hash = "#/profile";
  render(<App />);
  await screen.findByText("asha@example.com");
  let release!: () => void;
  server.next("POST /auth/logout", () => new Promise<Response>((r) => (release = () => r(new Response(null, { status: 204 })))));
  await userEvent.setup().click(screen.getByRole("button", { name: /sign out/i }));
  await waitFor(() => expect(release).toBeTypeOf("function"));
  server.next("GET /auth/me", () => me("ravi@example.com"));
  const tab = new BroadcastChannel("twiggy.auth");
  tab.postMessage({ type: "auth-changed" });
  await screen.findByText("ravi@example.com");
  release();
  await new Promise((r) => setTimeout(r, 50));
  window.location.hash = "#/profile"; // a signed-out visitor would be turned away from here
  expect(await screen.findByText("ravi@example.com")).toBeTruthy();
  tab.close();
});
