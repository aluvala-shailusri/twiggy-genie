import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "../src/App";
import { REQUEST_TIMEOUT_MS } from "../src/api/http";
import { deferred, json, orderUuid, shop } from "./shop";

const open = (hash: string) => (window.location.hash = hash);
const placeButton = () => screen.getByRole("button", { name: /^Place order/ }) as HTMLButtonElement;
const posts = (server: ReturnType<typeof shop>) => server.of("POST", "/orders");
const agree = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));

async function checkout(timers = false, setup?: (s: ReturnType<typeof shop>) => void) {
  const server = shop();
  (server.state.profile as Record<string, unknown>).address = "12 Lake Rd";
  server.fill({ D1: 2, D2: 1 });
  setup?.(server);
  open("#/checkout");
  if (timers) vi.useFakeTimers({ shouldAdvanceTime: true });
  const view = render(<App />);
  const user = userEvent.setup(timers ? { advanceTimers: vi.advanceTimersByTime } : undefined);
  await screen.findByRole("checkbox", { name: /I’ve checked the items/ });
  return { server, user, view };
}

/** A request that is answered, or refused, only when the test says so. */
function pending() {
  let reject!: (e: unknown) => void;
  const promise = new Promise<Response>((_, r) => (reject = r));
  return { answer: () => promise, fail: () => reject(new TypeError("Failed to fetch")) };
}

const POLL = 15_000;
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

afterEach(() => vi.useRealTimers());

function seed(server: ReturnType<typeof shop>) {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 25, 10, m)).toISOString();
  const item = { dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 };
  server.state.orders = [
    { orderId: "00000000-0000-4000-9000-000000000002", restaurant: { id: "R1", name: "Spice Room" }, status: "PREPARING", items: [item], total: 200, etaMinutes: 40, address: "12 Lake Rd", placedAt: at(20), timeline: [{ status: "PLACED", at: at(20) }, { status: "ACCEPTED", at: at(25) }, { status: "PREPARING", at: at(30) }] },
  ];
}

// ---------------------------------------------------------------- placement

test("a review that runs out while the order is being placed does not claim that nothing was ordered", async () => {
  const { server, user } = await checkout(true, (s) => (s.state.previewTtlMs = 5_000));
  await agree(user);
  const wait = pending();
  server.next("POST /orders", wait.answer);
  await user.click(placeButton());
  expect(screen.getByRole("button", { name: "Placing your order…" })).toBeTruthy();

  await advance(6_000); // the page's own clock passes the expiry while the request is out
  expect(screen.queryByText(/has expired/)).toBeNull();
  expect(screen.queryByText(/Nothing was ordered/)).toBeNull();
  expect(screen.getByRole("button", { name: "Placing your order…" })).toBeTruthy();

  wait.fail(); // and the answer never comes
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("couldn’t confirm whether your order was placed");
  expect(alert.textContent).not.toContain("Nothing was ordered");
  expect(screen.queryByText(/has expired/)).toBeNull();

  // The server, asked again, is the one that says what became of it. It never saw the order.
  await user.click(screen.getByRole("button", { name: "Check again" }));
  expect((await screen.findByRole("alert")).textContent).toContain("This review expired. Nothing was ordered.");
  expect(server.state.orders).toHaveLength(0);
});

test("the unknown-outcome notice says that checking again can place the authorized order", async () => {
  const { server, user } = await checkout();
  await agree(user);
  server.next("POST /orders", () => Promise.reject(new TypeError("Failed")));
  await user.click(placeButton());
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/never reached the server, this is the request that places that order/);
  expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1, name: "Review your order" })); // not lost to the document
  expect(alert.textContent).toMatch(/never place a second order/);
});

test("a request that never answers is given up on, and is treated as unknown rather than failed", async () => {
  const { server, user } = await checkout(true);
  await agree(user);
  server.next("POST /orders", () => new Promise<Response>(() => {})); // hangs for ever
  await user.click(placeButton());
  expect(screen.getByRole("button", { name: "Placing your order…" })).toBeTruthy();

  await advance(REQUEST_TIMEOUT_MS + 500);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("couldn’t confirm whether your order was placed");
  expect(alert.textContent).not.toContain("Nothing was ordered");
  expect(screen.queryByRole("button", { name: "Placing your order…" })).toBeNull();
});

test("after a reload during an unknown placement, recovery is offered and nothing is placed by itself", async () => {
  const { server, user, view } = await checkout();
  await agree(user);
  server.state.dropNextPlacement = true; // placed on the server, answer lost
  await user.click(placeButton());
  await screen.findByText(/couldn’t confirm whether your order was placed/);
  expect(server.state.orders).toHaveLength(1);

  view.unmount(); // the page goes away: reload, or leaving and coming back
  const previews = server.of("POST", "/orders/preview").length;
  const sent = posts(server).length;
  render(<App />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("couldn’t confirm whether your order was placed");
  expect(screen.queryByRole("checkbox")).toBeNull(); // no fresh review, no way to order again
  expect(server.of("POST", "/orders/preview")).toHaveLength(previews);
  expect(posts(server)).toHaveLength(sent); // nothing was sent without a click

  await userEvent.setup().click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(window.location.hash).toBe(`#/orders/${orderUuid(1)}`);
  expect(server.state.orders).toHaveLength(1);
  expect(posts(server).map((c) => c.body.confirmationId)).toEqual(["conf-1", "conf-1"]);
  expect(window.sessionStorage.length).toBe(0); // answered, so there is nothing left to recover
});

test("after a reload, recovery of a placement that never reached the server places it once, on request", async () => {
  const { server, user, view } = await checkout();
  await agree(user);
  server.next("POST /orders", () => Promise.reject(new TypeError("Failed")));
  await user.click(placeButton());
  await screen.findByText(/couldn’t confirm/);
  view.unmount();
  render(<App />);
  await screen.findByRole("button", { name: "Check again" });
  expect(server.state.orders).toHaveLength(0);
  await userEvent.setup().click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(server.state.orders).toHaveLength(1);
});

test("a recovery that is rate limited stays recoverable with the same confirmation, then succeeds", async () => {
  const { server, user } = await checkout(true);
  await agree(user);
  server.next("POST /orders", () => Promise.reject(new TypeError("Failed")));
  await user.click(placeButton());
  await screen.findByText(/couldn’t confirm whether your order was placed/);

  server.next("POST /orders", () => json(429, { error: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 5 }));
  await user.click(screen.getByRole("button", { name: "Check again" }));
  const status = await screen.findByText(/Too many requests\. Wait about 5 seconds/);
  expect(status).toBeTruthy();
  // Still unknown: not "failed", not "nothing was ordered", and the person can't hammer the server.
  expect(screen.getByText(/couldn’t confirm whether your order was placed/)).toBeTruthy();
  expect(screen.queryByText(/Nothing was ordered/)).toBeNull();
  const wait = screen.getByRole("button", { name: "Please wait…" }) as HTMLButtonElement;
  expect(wait.disabled).toBe(true);

  await advance(5_500);
  const again = (await screen.findByRole("button", { name: "Check again" })) as HTMLButtonElement;
  expect(again.disabled).toBe(false);
  await user.click(again);
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(server.state.orders).toHaveLength(1);
  expect(posts(server).map((c) => c.body.confirmationId)).toEqual(["conf-1", "conf-1", "conf-1"]);
});

test("session expiry during recovery signs out and keeps the confirmation unanswered", async () => {
  const { server, user } = await checkout();
  await agree(user);
  server.next("POST /orders", () => Promise.reject(new TypeError("Failed")));
  await user.click(placeButton());
  await screen.findByText(/couldn’t confirm/);
  server.state.session = false;
  await user.click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(window.sessionStorage.length).toBe(1); // still unanswered: it can be recovered after signing in
});

test("another account on the same tab does not inherit a pending placement", async () => {
  window.sessionStorage.setItem("twiggy.pendingPlacement", JSON.stringify([{ confirmationId: "conf-9", owner: "someone-else@example.com", sentAt: Date.now() }]));
  await checkout();
  expect(screen.queryByText(/couldn’t confirm/)).toBeNull();
  // The other account's record is ignored, not deleted or overwritten.
  expect(JSON.parse(window.sessionStorage.getItem("twiggy.pendingPlacement")!)).toMatchObject([{ confirmationId: "conf-9", owner: "someone-else@example.com" }]);
});

test("high-value approval still needs the second confirmation, and a lost answer is recoverable from the dialog's request", async () => {
  const { server, user } = await checkout(false, (s) => (s.state.prices.D1 = 1500));
  await agree(user);
  await user.click(placeButton());
  const dialog = await screen.findByRole("alertdialog", { name: "Confirm a high-value order" });
  expect(posts(server)).toHaveLength(0);
  server.state.dropNextPlacement = true;
  await user.click(within(dialog).getByRole("button", { name: /Yes, place/ }));
  await screen.findByText(/couldn’t confirm whether your order was placed/);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(server.state.orders).toHaveLength(1);
});

// ---------------------------------------------------------------- order page

test("the order heading takes focus when the order arrives, not before", async () => {
  const server = shop();
  seed(server);
  const wait = deferred();
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", wait.answer);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  render(<App />);
  await screen.findByRole("status", { name: "" }).catch(() => undefined);
  expect(screen.queryByRole("heading", { level: 1, name: "Spice Room" })).toBeNull();
  wait.release(await json(200, { order: server.state.orders[0] }));
  const heading = await screen.findByRole("heading", { level: 1, name: "Spice Room" });
  await waitFor(() => expect(document.activeElement).toBe(heading));
});

test("a poll that is answered out of order never replaces newer state", async () => {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });

  const older = structuredClone(server.state.orders[0]); // read first, answered last
  server.advance("00000000-0000-4000-9000-000000000002", "OUT_FOR_DELIVERY");
  const newer = structuredClone(server.state.orders[0]);
  const first = deferred();
  const second = deferred();
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", first.answer);
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", second.answer);
  await user.click(screen.getByRole("button", { name: "Refresh status" }));
  await user.click(screen.getByRole("button", { name: "Refresh status" }));

  second.release(await json(200, { order: newer }));
  await waitFor(() => expect(screen.getAllByText("Out for delivery").length).toBeGreaterThan(0));
  first.release(await json(200, { order: older }));
  await act(async () => void (await Promise.resolve()));
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.getAllByText("Out for delivery").length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull(); // the older answer would have brought it back
  expect(screen.queryByText("Being prepared", { selector: ".status-badge" })).toBeNull();
});

test("a poll that finishes after a cancellation cannot bring the cancelled order back", async () => {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });

  const before = structuredClone(server.state.orders[0]);
  const slow = deferred();
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", slow.answer);
  await user.click(screen.getByRole("button", { name: "Refresh status" })); // read while still preparing
  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel order" }));
  await waitFor(() => expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0));

  slow.release(await json(200, { order: before }));
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
});

test("focus goes to the order heading after a successful cancellation", async () => {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });
  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel order" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  const heading = screen.getByRole("heading", { level: 1, name: "Spice Room" });
  await waitFor(() => expect(document.activeElement).toBe(heading));
  expect(document.body.contains(document.activeElement)).toBe(true);
});

test("a lost cancellation response is not called a failure: it is checked against the server, and cancelling is held back until then", async () => {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });

  server.state.dropNextCancel = true; // cancelled on the server; the answer is lost
  const check = deferred();
  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", check.answer); // the check that follows is itself slow
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel order" }));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("couldn’t confirm whether your order was cancelled");
  expect(screen.queryByText(/has not been (changed|cancelled)/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull(); // no second try on a guess
  expect(screen.queryByRole("alertdialog")).toBeNull();

  check.release(await json(200, { order: server.state.orders[0] }));
  await waitFor(() => expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0));
  await waitFor(() => expect(screen.queryByText(/couldn’t confirm whether your order was cancelled/)).toBeNull());
  expect(screen.getAllByText("Your order was cancelled.").length).toBeGreaterThan(0);
  expect(server.state.orders[0].status).toBe("CANCELLED");
  expect(server.of("POST", "/orders/00000000-0000-4000-9000-000000000002/cancel")).toHaveLength(1);
  const heading = screen.getByRole("heading", { level: 1, name: "Spice Room" });
  await waitFor(() => expect(document.activeElement).toBe(heading));
});

/** Opens the seeded order and fails the next cancellation without the server having committed it. */
async function doubtful(timers = false) {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  if (timers) vi.useFakeTimers({ shouldAdvanceTime: true });
  render(<App />);
  const user = userEvent.setup(timers ? { advanceTimers: vi.advanceTimersByTime } : undefined);
  await screen.findByRole("list", { name: "Order progress" });
  return { server, user };
}
const askToCancel = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel order" }));
};
const cancelsSent = (server: ReturnType<typeof shop>) => server.of("POST", "/orders/00000000-0000-4000-9000-000000000002/cancel").length;
const doubtText = /couldn’t confirm whether your order was cancelled/;

test("a read that began before the doubtful cancellation cannot settle it", async () => {
  const { server, user } = await doubtful();
  const old = deferred();
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", old.answer);
  await user.click(screen.getByRole("button", { name: "Refresh status" })); // started before the cancellation
  const stale = structuredClone(server.state.orders[0]);
  server.next("POST /orders/00000000-0000-4000-9000-000000000002/cancel", () => Promise.reject(new TypeError("Failed")));
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", () => Promise.reject(new TypeError("Failed"))); // and the check fails too
  await askToCancel(user);
  await screen.findByText(doubtText);

  old.release(await json(200, { order: stale }));
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.getByText(doubtText)).toBeTruthy();
  expect(screen.queryByText(/Your order was not cancelled/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
});

test("an earlier PREPARING answer is not read as a failed cancellation while the cancellation is still committing", async () => {
  const { server, user } = await doubtful();
  server.next("POST /orders/00000000-0000-4000-9000-000000000002/cancel", () => Promise.reject(new TypeError("Failed"))); // reply lost; the server has not committed yet
  await askToCancel(user);
  await screen.findByText(doubtText);
  // The check that follows is answered from before the commit: still PREPARING.
  await waitFor(() => expect(server.of("GET", "/orders/00000000-0000-4000-9000-000000000002").length).toBeGreaterThan(1));
  await screen.findByText(/latest check still shows “Being prepared”/);
  expect(screen.queryByText(/Your order was not cancelled/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull(); // no second try on a guess

  // The cancellation now commits behind the page. A later check sees it, and the doubt is closed as cancelled.
  server.advance("00000000-0000-4000-9000-000000000002", "CANCELLED");
  await user.click(screen.getByRole("button", { name: "Check status" }));
  await waitFor(() => expect(screen.queryByText(doubtText)).toBeNull());
  expect(screen.getAllByText("Your order was cancelled.").length).toBeGreaterThan(0);
  expect(screen.queryByText(/Your order was not cancelled/)).toBeNull();
  expect(cancelsSent(server)).toBe(1); // never repeated by itself
});

test("a stale PREPARING answer that arrives after the cancelled one changes nothing", async () => {
  const { server, user } = await doubtful();
  const first = deferred();
  const second = deferred();
  server.next("POST /orders/00000000-0000-4000-9000-000000000002/cancel", () => Promise.reject(new TypeError("Failed")));
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", first.answer); // the automatic check, slow
  await askToCancel(user);
  await screen.findByText(doubtText);
  const before = structuredClone(server.state.orders[0]);
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", second.answer);
  await user.click(screen.getByRole("button", { name: "Check status" }));
  server.advance("00000000-0000-4000-9000-000000000002", "CANCELLED");
  const after = structuredClone(server.state.orders[0]);

  second.release(await json(200, { order: after })); // the newer read comes back first
  await waitFor(() => expect(screen.queryByText(doubtText)).toBeNull());
  expect(screen.getAllByText("Your order was cancelled.").length).toBeGreaterThan(0);
  first.release(await json(200, { order: before })); // then the older one, from before the commit
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
  expect(screen.getAllByText("Your order was cancelled.").length).toBeGreaterThan(0);
  expect(screen.queryByText(/Your order was not cancelled/)).toBeNull();
  expect(screen.queryByText(doubtText)).toBeNull();
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
  expect(cancelsSent(server)).toBe(1);
});

const WINDOW = 30_000; // the old settlement window: nothing about a cancellation may be concluded from it

test("a cancellation that hangs stays uncertain for as long as reads show the order cancellable, and is never retried", async () => {
  const { server, user } = await doubtful(true);
  server.next("POST /orders/00000000-0000-4000-9000-000000000002/cancel", () => new Promise<Response>(() => {}));
  await askToCancel(user);
  await advance(REQUEST_TIMEOUT_MS + 500);
  await screen.findByText(doubtText);
  await waitFor(() => expect(server.of("GET", "/orders/00000000-0000-4000-9000-000000000002").length).toBeGreaterThan(1)); // given up on, so it is checked
  expect(screen.queryByText(/Your order was not cancelled/)).toBeNull();

  const reads = server.of("GET", "/orders/00000000-0000-4000-9000-000000000002").length;
  await advance(WINDOW + POLL); // well past the old settlement window
  expect(server.of("GET", "/orders/00000000-0000-4000-9000-000000000002").length).toBeGreaterThan(reads); // still being read, and still PREPARING
  await advance(10 * 60_000); // and ten minutes more
  expect(screen.getByText(doubtText)).toBeTruthy();
  expect(screen.queryByText(/Your order was not cancelled/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull(); // no second try offered on a guess
  expect(screen.getByRole("button", { name: "Check status" })).toBeTruthy(); // but it can always be asked again
  expect(screen.getByText(/latest check still shows “Being prepared”/)).toBeTruthy();
  expect(server.state.orders[0].status).toBe("PREPARING");
  expect(cancelsSent(server)).toBe(1); // nothing tried again for them
});

test("a cancellation that commits long after the settlement window is recognised as cancelled", async () => {
  const { server, user } = await doubtful(true);
  server.next("POST /orders/00000000-0000-4000-9000-000000000002/cancel", () => Promise.reject(new TypeError("Failed")));
  await askToCancel(user);
  await screen.findByText(doubtText);
  await advance(WINDOW + 5 * POLL);
  expect(screen.getByText(doubtText)).toBeTruthy();
  expect(screen.queryByText(/Your order was not cancelled/)).toBeNull();

  server.advance("00000000-0000-4000-9000-000000000002", "CANCELLED"); // the request was only slow: it commits long after the window
  await advance(POLL + 500);
  await waitFor(() => expect(screen.queryByText(doubtText)).toBeNull());
  expect(screen.getAllByText("Your order was cancelled.").length).toBeGreaterThan(0);
  expect(screen.queryByText(/Your order was not cancelled/)).toBeNull();
  expect(cancelsSent(server)).toBe(1);
});

test("out-of-order reads after the settlement window cannot undo a cancelled answer or invent a failure", async () => {
  const { server, user } = await doubtful(true);
  server.next("POST /orders/00000000-0000-4000-9000-000000000002/cancel", () => Promise.reject(new TypeError("Failed")));
  await askToCancel(user);
  await screen.findByText(doubtText);
  await advance(WINDOW + POLL);

  const slow = deferred();
  const quick = deferred();
  const before = structuredClone(server.state.orders[0]); // PREPARING
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", slow.answer);
  await user.click(screen.getByRole("button", { name: "Check status" })); // sent first, answered last
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", quick.answer);
  await user.click(screen.getByRole("button", { name: "Check status" }));
  server.advance("00000000-0000-4000-9000-000000000002", "CANCELLED");
  quick.release(await json(200, { order: structuredClone(server.state.orders[0]) }));
  await waitFor(() => expect(screen.queryByText(doubtText)).toBeNull());
  slow.release(await json(200, { order: before })); // an answer from before the commit, arriving after it
  await advance(50);
  expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
  expect(screen.getAllByText("Your order was cancelled.").length).toBeGreaterThan(0);
  expect(screen.queryByText(/Your order was not cancelled/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
  expect(cancelsSent(server)).toBe(1);
});

test("a status past the point of cancelling ends the doubt as not cancelled at once", async () => {
  const { server, user } = await doubtful();
  server.next("POST /orders/00000000-0000-4000-9000-000000000002/cancel", () => Promise.reject(new TypeError("Failed")));
  await askToCancel(user);
  await screen.findByText(doubtText);
  server.advance("00000000-0000-4000-9000-000000000002", "OUT_FOR_DELIVERY");
  await user.click(screen.getByRole("button", { name: "Check status" }));
  await waitFor(() => expect(screen.queryByText(doubtText)).toBeNull());
  expect(screen.getAllByText(/Your order was not cancelled\. Out for delivery/).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
});

// ---------------------------------------------------------------- recovery, bound to its own confirmation

const order201 = (id = orderUuid(1)) => {
  const at = new Date().toISOString();
  const item = { dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 };
  return json(201, { order: { orderId: id, restaurant: { id: "R1", name: "Spice Room" }, status: "PLACED", items: [item], total: 200, etaMinutes: 40, address: "12 Lake Rd", placedAt: at, timeline: [{ status: "PLACED", at }] } });
};
const KEY = "twiggy.pendingPlacement";
const newer = { confirmationId: "conf-newer", owner: "asha@example.com", sentAt: Date.now() };

test("leaving the page during an unresolved placement does not send the person back when it is answered", async () => {
  const { server, user } = await checkout();
  await agree(user);
  const wait = deferred();
  server.next("POST /orders", wait.answer);
  await user.click(placeButton());
  expect(JSON.parse(window.sessionStorage.getItem(KEY)!)[0].confirmationId).toBe("conf-1");

  open("#/cart"); // navigation away while the placement is unresolved
  await screen.findByRole("heading", { level: 1, name: /cart/i });
  wait.release(await order201());
  await new Promise((r) => setTimeout(r, 30));
  expect(window.location.hash).toBe("#/cart"); // not pulled to the order
  expect(window.sessionStorage.getItem(KEY)).toBeNull(); // but the answered record is gone
});

test("a reload while the placement request is still out offers recovery, sends nothing, and a later check finds the one order", async () => {
  const { server, user, view } = await checkout();
  await agree(user);
  const orphan = deferred();
  server.next("POST /orders", orphan.answer);
  await user.click(placeButton());
  await waitFor(() => expect(posts(server)).toHaveLength(1));
  view.unmount(); // the tab reloads while the request is unanswered
  const reborn = render(<App />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("couldn’t confirm whether your order was placed");
  expect(posts(server)).toHaveLength(1); // the reload placed nothing
  expect(screen.queryByRole("checkbox")).toBeNull();

  // The orphaned request is finally carried out by the server; its answer goes nowhere.
  const placed = await order201();
  orphan.release(placed.clone());
  server.state.orders.unshift((await placed.json()).order);
  server.state.confirmations["conf-1"].used = true;
  server.state.confirmations["conf-1"].orderId = orderUuid(1);
  await userEvent.setup().click(screen.getByRole("button", { name: "Check again" }));
  await waitFor(() => expect(window.location.hash).toBe(`#/orders/${orderUuid(1)}`));
  expect(posts(server)).toHaveLength(2); // exactly one more, on request
  expect(server.state.orders).toHaveLength(1);
  reborn.unmount();
});

test("coming back after leaving mid-placement offers recovery, and places nothing by itself", async () => {
  const { server, user } = await checkout();
  await agree(user);
  const wait = deferred();
  server.next("POST /orders", wait.answer);
  await user.click(placeButton());
  open("#/cart");
  await screen.findByRole("heading", { level: 1, name: /cart/i });
  const sent = posts(server).length;
  open("#/checkout");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("couldn’t confirm whether your order was placed");
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(posts(server)).toHaveLength(sent);
});

test.each([
  ["an order", () => order201()],
  ["an expiry", () => json(409, { error: "CONFIRMATION_EXPIRED" })],
  ["a stale review", () => json(409, { error: "CONFIRMATION_STALE" })],
])("a late answer (%s) for an earlier placement cannot clear a newer pending confirmation", async (_name, answer) => {
  const { server, user } = await checkout();
  await agree(user);
  const wait = deferred();
  server.next("POST /orders", wait.answer);
  await user.click(placeButton());
  open("#/cart");
  await screen.findByRole("heading", { level: 1, name: /cart/i });
  window.sessionStorage.setItem(KEY, JSON.stringify([newer])); // a newer placement has been left unanswered since
  wait.release(await answer());
  await new Promise((r) => setTimeout(r, 30));
  expect(JSON.parse(window.sessionStorage.getItem(KEY)!)).toMatchObject([{ confirmationId: "conf-newer" }]);
});

test("a late answer for a different account's placement cannot clear this account's record", async () => {
  const { server, user } = await checkout();
  await agree(user);
  const wait = deferred();
  server.next("POST /orders", wait.answer);
  await user.click(placeButton());
  open("#/cart");
  await screen.findByRole("heading", { level: 1, name: /cart/i });
  window.sessionStorage.setItem(KEY, JSON.stringify([{ confirmationId: "conf-1", owner: "other@example.com", sentAt: Date.now() }]));
  wait.release(await order201());
  await new Promise((r) => setTimeout(r, 30));
  expect(JSON.parse(window.sessionStorage.getItem(KEY)!)[0].owner).toBe("other@example.com");
});

test("the same account signing back in after the session expired recovers the same confirmation, once, on request", async () => {
  const { server, user } = await checkout();
  await agree(user);
  server.state.dropNextPlacement = true; // placed on the server, answer lost
  await user.click(placeButton());
  await screen.findByText(/couldn’t confirm/);
  server.state.session = false;
  await user.click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(JSON.parse(window.sessionStorage.getItem(KEY)!)[0].confirmationId).toBe("conf-1");

  server.state.session = true;
  server.next("POST /auth/login", () => json(200, { user: { email: "asha@example.com", createdAt: "2026-01-05T10:00:00Z" } }));
  await user.type(screen.getByLabelText("Email"), "asha@example.com");
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  const sent = posts(server).length;
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t confirm whether your order was placed");
  expect(window.location.hash).toBe("#/checkout");
  expect(posts(server)).toHaveLength(sent); // signing in placed nothing
  expect(screen.queryByRole("checkbox")).toBeNull();

  await user.click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(server.state.orders).toHaveLength(1);
  expect(window.sessionStorage.getItem(KEY)).toBeNull();
});

test("a different account signing in does not inherit the pending confirmation", async () => {
  const { server, user } = await checkout();
  await agree(user);
  server.state.dropNextPlacement = true;
  await user.click(placeButton());
  await screen.findByText(/couldn’t confirm/);
  server.state.session = false;
  await user.click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByRole("heading", { name: "Welcome back" });
  server.state.session = true;
  server.next("POST /auth/login", () => json(200, { user: { email: "ravi@example.com", createdAt: "2026-01-05T10:00:00Z" } }));
  await user.type(screen.getByLabelText("Email"), "ravi@example.com");
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(window.location.hash).toBe("#/checkout"));
  await screen.findByText("Your cart is empty."); // the dropped placement did go through, so the new account starts afresh
  expect(screen.queryByText(/couldn’t confirm whether your order was placed/)).toBeNull();
  // The first account's record is ignored for the new account, not deleted.
  expect(JSON.parse(window.sessionStorage.getItem(KEY)!)).toMatchObject([{ confirmationId: "conf-1", owner: "asha@example.com" }]);
});

test.each([
  ["no order id", {}],
  ["an order id that is not a string", { orderId: 12 }],
  ["an order id that is far too long", { orderId: "x".repeat(200) }],
  ["an order id with markup and control characters", { orderId: "../x\n<img>" }],
  ["a short id that is not a UUID", { orderId: "o-2" }],
  ["a short path-like id", { orderId: "../orders" }],
  ["an id with a query string", { orderId: "00000000-0000-4000-8000-000000000001?x=1" }],
  ["a UUID with padding around it", { orderId: " 00000000-0000-4000-8000-000000000001 " }],
  ["a UUID-shaped id with a non-hex character", { orderId: "00000000-0000-4000-8000-00000000000g" }],
  ["a UUID of the wrong variant", { orderId: "00000000-0000-4000-c000-000000000001" }],
  ["a UUID with its hyphens removed", { orderId: "00000000000040008000000000000001" }],
  ["an empty id", { orderId: "" }],
])("CONFIRMATION_USED with %s is handled safely: nothing is followed, and the person is pointed to Orders", async (_name, details) => {
  const { server, user } = await checkout();
  await agree(user);
  server.next("POST /orders", () => json(409, { error: "CONFIRMATION_USED", ...details }));
  await user.click(placeButton());
  expect((await screen.findByText(/already placed\. Find it under Orders/)).textContent).toBeTruthy();
  expect(window.location.hash).toBe("#/checkout"); // not sent anywhere on the strength of an untrusted value
  expect(server.calls.filter((c) => c.path.startsWith("/orders/") && c.path !== "/orders/preview")).toHaveLength(0); // no route was built from it
  expect(screen.getByRole("link", { name: "Open orders" })).toBeTruthy();
  expect(window.sessionStorage.getItem(KEY)).toBeNull();
  expect(posts(server)).toHaveLength(1); // and no further attempt
});

test.each([
  ["lower case", orderUuid(7)],
  ["upper case", orderUuid(7).toUpperCase()],
])("CONFIRMATION_USED with a valid %s UUID leads to that order", async (_name, id) => {
  const { server, user } = await checkout();
  await agree(user);
  server.next("POST /orders", () => json(409, { error: "CONFIRMATION_USED", orderId: id }));
  await user.click(placeButton());
  await waitFor(() => expect(window.location.hash).toBe(`#/orders/${id}`));
  expect(posts(server)).toHaveLength(1);
  expect(window.sessionStorage.getItem(KEY)).toBeNull();
});

test("a confirmation that was consumed and has since expired still leads to its order, not to an expiry message", async () => {
  const { server, user, view } = await checkout();
  await agree(user);
  server.state.dropNextPlacement = true; // placed, answer lost
  await user.click(placeButton());
  await screen.findByText(/couldn’t confirm/);
  view.unmount();
  server.state.confirmations["conf-1"].expiresAt = Date.now() - 60_000; // the review has since run out
  render(<App />);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Check again" }));
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(window.location.hash).toBe(`#/orders/${orderUuid(1)}`);
  expect(screen.queryByText(/expired/)).toBeNull();
  expect(server.state.orders).toHaveLength(1);
  expect(window.sessionStorage.getItem(KEY)).toBeNull();
});

/**
 * Headers arrive and the body never does. Like a real fetch, reading it fails only when the caller's own
 * request is aborted: if the app set no deadline for the whole exchange, this would wait forever.
 */
const stalledBody = (server: ReturnType<typeof shop>, status: number) => {
  const signal = server.signal()!;
  return Promise.resolve(
    new Response(new ReadableStream({ start: (c) => signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")), { once: true }) }), { status, headers: { "content-type": "application/json" } }),
  );
};

test("a response whose body stalls after the headers is given up on as unknown, not as a refusal", async () => {
  const { server, user } = await checkout(true);
  await agree(user);
  server.next("POST /orders", () => stalledBody(server, 201));
  await user.click(placeButton());
  expect(screen.getByRole("button", { name: "Placing your order…" })).toBeTruthy();
  await advance(REQUEST_TIMEOUT_MS + 500);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("couldn’t confirm whether your order was placed");
  expect(alert.textContent).not.toContain("Nothing was ordered");
  expect(JSON.parse(window.sessionStorage.getItem(KEY)!)[0].confirmationId).toBe("conf-1");
});

test("a cancellation response whose body stalls is treated as uncertain, not failed", async () => {
  const { server, user } = await doubtful(true);
  server.next("POST /orders/00000000-0000-4000-9000-000000000002/cancel", () => stalledBody(server, 200));
  await askToCancel(user);
  await advance(REQUEST_TIMEOUT_MS + 500);
  await screen.findByText(doubtText);
  expect(screen.queryByText(/has not been changed/)).toBeNull();
});

// ---------------------------------------------------------------- long content

const UNBROKEN = "SriVenkateshwaraTiffinAndMealsCornerForAuthenticTraditionalSouthIndianBrk"; // 75 characters (names are kept to 80), no break opportunity
const UNBROKEN_ADDRESS = "Flat4B-" + "ExtremelyLongUnbrokenStreetNameWithoutAnySpaces".repeat(3) + ",Bengaluru";
const longOrder = (id: string) => {
  const at = new Date().toISOString();
  return { orderId: id, restaurant: { id: "R1", name: UNBROKEN }, status: "PREPARING", items: [{ dishId: "D1", name: UNBROKEN, quantity: 100, unitPrice: 999_999, lineTotal: 99_999_900 }], total: 99_999_900, etaMinutes: 40, address: UNBROKEN_ADDRESS, placedAt: at, timeline: [{ status: "PLACED", at }, { status: "PREPARING", at }] };
};
/** Every element whose own text is exactly `text`: found by what is rendered, so truncation or omission fails. */
const rendered = (text: string) => screen.queryAllByText((_, el) => !!el && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent === text));

test("long unbroken names, totals and addresses are rendered in full on checkout, confirmation, order and history", async () => {
  const server = shop();
  (server.state.profile as Record<string, unknown>).address = "12 Lake Rd";
  server.fill({ D1: 1 });
  server.next("POST /orders/preview", () =>
    json(200, {
      confirmationId: "conf-long", restaurant: { id: "R1", name: UNBROKEN },
      items: [{ dishId: "D1", name: UNBROKEN, quantity: 100, unitPrice: 999_999, lineTotal: 99_999_900 }],
      total: 99_999_900, etaMinutes: 40, address: UNBROKEN_ADDRESS, expiresAt: new Date(Date.now() + 600_000).toISOString(),
      requiresExtraConfirmation: true, effectiveRestrictions: { diet: null, allergens: [], maxTotal: null },
    }),
  );
  server.state.orders = [longOrder("00000000-0000-4000-9000-0000000000a1")];
  open("#/checkout");
  render(<App />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("checkbox", { name: /I’ve checked the items/ }));
  expect(rendered(UNBROKEN).length).toBeGreaterThanOrEqual(1); // restaurant heading
  expect(screen.getAllByText(new RegExp(`100 × ${UNBROKEN}`)).length).toBe(1); // the dish name, whole
  expect(rendered(UNBROKEN_ADDRESS).length).toBe(1);
  expect(screen.getAllByText(/₹99999900/).length).toBeGreaterThan(0);
  await user.click(placeButton()); // the second-agreement dialog carries the same values
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("₹99999900");

  open("#/orders/00000000-0000-4000-9000-0000000000a1");
  await screen.findByRole("list", { name: "Order progress" });
  expect(rendered(UNBROKEN).length).toBeGreaterThanOrEqual(1);
  expect(rendered(UNBROKEN_ADDRESS).length).toBe(1);
  open("#/orders");
  await waitFor(() => expect(rendered(UNBROKEN).some((el) => el.closest("a.card-link"))).toBe(true)); // the history entry itself
});
