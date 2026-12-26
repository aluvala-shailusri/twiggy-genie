import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { App } from "../src/App";
import { clearUncertain, isUncertain, markUncertain } from "../src/orders/uncertain";
import { json, shop } from "./shop";

/**
 * A cancellation whose outcome is unknown outlives the page: it is stored for this tab, bound to the
 * account and the exact order, restored on load, and ended only by the server's own state.
 */
const ID = "00000000-0000-4000-9000-000000000002";
const OTHER = "00000000-0000-4000-9000-000000000003";
const KEY = "twiggy.uncertainCancellations";
const open = (hash: string) => (window.location.hash = hash);
const doubt = /couldn’t confirm whether your order was cancelled/;
const stored = (): Array<{ orderId: string; owner: string; sentAt: number }> => JSON.parse(window.sessionStorage.getItem(KEY) ?? "[]");
const cancels = (server: ReturnType<typeof shop>, id = ID) => server.of("POST", `/orders/${id}/cancel`).length;

function seed(server: ReturnType<typeof shop>) {
  const at = new Date().toISOString();
  const item = { dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 };
  server.state.orders = [ID, OTHER].map((orderId) => ({ orderId, restaurant: { id: "R1", name: "Spice Room" }, status: "PREPARING", items: [item], total: 200, etaMinutes: 40, address: "12 Lake Rd", placedAt: at, timeline: [{ status: "PLACED", at }, { status: "PREPARING", at }] }));
}
async function begin() {
  const server = shop();
  seed(server);
  open(`#/orders/${ID}`);
  const view = render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });
  return { server, user, view };
}
const cancel = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel order" }));
};
/** A cancellation whose answer is lost, with the check that follows it failing too. */
async function lost(server: ReturnType<typeof shop>, user: ReturnType<typeof userEvent.setup>) {
  server.next(`POST /orders/${ID}/cancel`, () => Promise.reject(new TypeError("Failed")));
  await cancel(user);
  await screen.findByText(doubt);
}
const reload = (view: { unmount: () => void }) => {
  view.unmount();
  return render(<App />);
};
async function signInAs(server: ReturnType<typeof shop>, user: ReturnType<typeof userEvent.setup>, email: string) {
  if (server.state.session) {
    open("#/profile");
    await user.click(await screen.findByRole("button", { name: "Sign out" }));
    await screen.findByRole("link", { name: "Sign in" });
  }
  server.state.session = true;
  server.next("POST /auth/login", () => json(200, { user: { email, createdAt: "2026-01-05T10:00:00Z" } }));
  open("#/signin");
  await user.type(await screen.findByLabelText("Email"), email);
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("link", { name: "Profile" });
}

test("the doubt is written before the request is sent, bound to the account and the exact order", async () => {
  const { server, user } = await begin();
  server.next(`POST /orders/${ID}/cancel`, () => new Promise<Response>(() => {})); // never answers
  await cancel(user);
  await waitFor(() => expect(cancels(server)).toBe(1));
  expect(stored()).toMatchObject([{ orderId: ID, owner: "asha@example.com" }]);
});

test("after a reload the doubt is restored, nothing is cancelled again, and the server state still decides", async () => {
  const { server, user, view } = await begin();
  await lost(server, user);
  expect(stored()).toHaveLength(1);

  reload(view);
  await screen.findByText(doubt);
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull(); // no second try on a guess
  await waitFor(() => expect(server.of("GET", `/orders/${ID}`).length).toBeGreaterThan(2)); // it re-reads the order
  expect(screen.getByText(doubt)).toBeTruthy(); // PREPARING proves nothing
  expect(cancels(server)).toBe(1);
  expect(stored()).toHaveLength(1);

  server.advance(ID, "CANCELLED"); // the request had committed after all
  await userEvent.setup().click(screen.getByRole("button", { name: "Check status" }));
  await waitFor(() => expect(screen.queryByText(doubt)).toBeNull());
  expect(screen.getAllByText("Your order was cancelled.").length).toBeGreaterThan(0);
  expect(stored()).toHaveLength(0);
  expect(cancels(server)).toBe(1);
});

test("a reload while the cancellation is still in flight keeps the doubt too", async () => {
  const { server, user, view } = await begin();
  server.next(`POST /orders/${ID}/cancel`, () => new Promise<Response>(() => {}));
  await cancel(user);
  await waitFor(() => expect(cancels(server)).toBe(1));
  reload(view);
  await screen.findByText(doubt);
  expect(cancels(server)).toBe(1);
});

test("after a reload, an order that has moved past cancelling closes the doubt as not cancelled", async () => {
  const { server, user, view } = await begin();
  await lost(server, user);
  server.advance(ID, "OUT_FOR_DELIVERY");
  reload(view);
  await screen.findAllByText(/Your order was not cancelled/);
  expect(screen.queryByText(doubt)).toBeNull();
  expect(stored()).toHaveLength(0);
  expect(cancels(server)).toBe(1);
});

test("the doubt belongs to its own account: another account on the same tab neither sees it nor removes it", async () => {
  const { server, user, view } = await begin();
  await lost(server, user);
  await signInAs(server, user, "ravi@example.com");
  open(`#/orders/${ID}`);
  await screen.findByRole("list", { name: "Order progress" });
  expect(screen.queryByText(doubt)).toBeNull();
  expect(screen.getByRole("button", { name: "Cancel order" })).toBeTruthy(); // for ravi it is an ordinary order
  expect(stored()).toMatchObject([{ orderId: ID, owner: "asha@example.com" }]); // still asha's, untouched

  // Ravi's own server-confirmed state does not settle asha's doubt.
  server.advance(ID, "OUT_FOR_DELIVERY");
  await user.click(screen.getByRole("button", { name: "Refresh status" }));
  await screen.findAllByText(/Out for delivery/);
  expect(stored()).toMatchObject([{ owner: "asha@example.com" }]);

  // Asha signing back in is still in doubt about it, until the server's state settles it.
  await signInAs(server, user, "asha@example.com");
  open(`#/orders/${ID}`);
  await screen.findAllByText(/Your order was not cancelled/);
  expect(stored()).toHaveLength(0);
  view.unmount();
});

test("a doubt about one order is not a doubt about another", async () => {
  const { server, user, view } = await begin();
  await lost(server, user);
  view.unmount();
  open(`#/orders/${OTHER}`);
  render(<App />);
  await screen.findByRole("list", { name: "Order progress" });
  expect(screen.queryByText(doubt)).toBeNull();
  expect(screen.getByRole("button", { name: "Cancel order" })).toBeTruthy();
});

test("an expired session keeps the doubt, and signing back in as the same account restores it", async () => {
  const { server, user } = await begin();
  await lost(server, user);
  server.state.session = false;
  await user.click(screen.getByRole("button", { name: "Check status" })); // the next read is refused: the session is gone
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(stored()).toMatchObject([{ orderId: ID, owner: "asha@example.com" }]);
  await signInAs(server, user, "asha@example.com");
  open(`#/orders/${ID}`);
  await screen.findByText(doubt);
  expect(cancels(server)).toBe(1);
});

test("signing out keeps it for that account only", async () => {
  const { server, user } = await begin();
  await lost(server, user);
  await signInAs(server, user, "ravi@example.com");
  expect(stored()).toMatchObject([{ owner: "asha@example.com" }]);
  open(`#/orders/${ID}`);
  await screen.findByRole("list", { name: "Order progress" });
  expect(screen.queryByText(doubt)).toBeNull();
});

test("a definite answer to a cancellation leaves nothing stored", async () => {
  const { server, user } = await begin();
  server.next(`POST /orders/${ID}/cancel`, () => json(409, { error: "NOT_CANCELLABLE", status: "OUT_FOR_DELIVERY" }));
  await cancel(user);
  await screen.findAllByText(/can’t be cancelled any more/);
  expect(stored()).toHaveLength(0);
});

test("a refused cancellation (400 or 429) is a definite answer and is not stored as a doubt", async () => {
  for (const [status, body] of [[400, { error: "INVALID" }], [429, { error: "RATE_LIMITED", retryAfterSeconds: 1 }]] as const) {
    const { server, user, view } = await begin();
    server.next(`POST /orders/${ID}/cancel`, () => json(status, body));
    await cancel(user);
    await screen.findByText(/Too many requests|didn’t work/);
    expect(stored()).toHaveLength(0);
    view.unmount();
    window.sessionStorage.clear();
  }
});

test("the answer to a cancellation that arrives after the page was left still settles it", async () => {
  const { server, user, view } = await begin();
  let answer!: (r: Response) => void;
  server.next(`POST /orders/${ID}/cancel`, () => new Promise<Response>((resolve) => (answer = resolve)));
  await cancel(user);
  await waitFor(() => expect(cancels(server)).toBe(1));
  view.unmount();
  expect(stored()).toHaveLength(1);
  answer(await json(409, { error: "NOT_CANCELLABLE", status: "DELIVERED" })); // a definite refusal, too late for the page
  await waitFor(() => expect(stored()).toHaveLength(0));
});

// ------------------------------------------------------------ the store itself

test("the store ignores other accounts, other orders, and damaged records", () => {
  markUncertain("asha@example.com", ID);
  expect(isUncertain("asha@example.com", ID)).toBe(true);
  expect(isUncertain("ravi@example.com", ID)).toBe(false);
  expect(isUncertain("asha@example.com", OTHER)).toBe(false);
  expect(isUncertain(null, ID)).toBe(false);
  clearUncertain("ravi@example.com", ID); // cannot remove asha's
  expect(isUncertain("asha@example.com", ID)).toBe(true);
  markUncertain("asha@example.com", "o-1"); // not an order id: never stored
  expect(stored()).toHaveLength(1);

  window.sessionStorage.setItem(KEY, JSON.stringify([{ orderId: ID, owner: "asha@example.com", sentAt: Date.now() - 400 * 24 * 3600_000 }]));
  expect(isUncertain("asha@example.com", ID)).toBe(true); // no expiry by age: only the server's state ends it
  for (const junk of ["{", "null", "[null,5,{}]", JSON.stringify([{ orderId: "o-1", owner: "asha@example.com", sentAt: Date.now() }])]) {
    window.sessionStorage.setItem(KEY, junk);
    expect(isUncertain("asha@example.com", ID)).toBe(false);
  }
  clearUncertain("asha@example.com", ID);
});
