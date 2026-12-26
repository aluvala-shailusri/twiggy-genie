import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "../src/App";
import { parseOrder, parsePreview } from "../src/api/orders";
import { deferred, json, orderUuid, shop } from "./shop";

const open = (hash: string) => (window.location.hash = hash);
const placeButton = () => screen.getByRole("button", { name: /^Place order/ }) as HTMLButtonElement;
const posts = (server: ReturnType<typeof shop>) => server.of("POST", "/orders");

async function checkout(lines: Record<string, number> = { D1: 2, D2: 1 }, setup?: (s: ReturnType<typeof shop>) => void) {
  const server = shop();
  (server.state.profile as Record<string, unknown>).address = "12 Lake Rd";
  server.fill(lines);
  setup?.(server);
  open("#/checkout");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("checkbox", { name: /I’ve checked the items/ });
  return { server, user };
}

afterEach(() => vi.useRealTimers());

test("checkout shows the server's cart, total, delivery details and restrictions before anything is ordered", async () => {
  const { server } = await checkout();
  const items = within(screen.getByRole("region", { name: "Spice Room" }));
  expect(items.getByText(/2 × Idli/)).toBeTruthy();
  expect(items.getByText("₹200")).toBeTruthy();
  expect(items.getByText("₹350")).toBeTruthy(); // total
  expect(items.getByText("12 Lake Rd")).toBeTruthy();
  expect(items.getByText(/about 40 min/)).toBeTruthy();
  expect(items.getByText("veg")).toBeTruthy();
  expect(items.getByText("dairy")).toBeTruthy();
  expect(server.of("POST", "/orders/preview")[0]!.body).toEqual({});
  expect(posts(server)).toHaveLength(0);
  expect(placeButton().disabled).toBe(true); // not until the person agrees
});

test("placing needs the person's agreement, then shows the order the server returned", async () => {
  const { server, user } = await checkout();
  await user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  expect(placeButton().disabled).toBe(false);
  const wait = deferred();
  server.next("POST /orders", wait.answer);
  await user.click(placeButton());

  // Until the server answers, nothing says it was placed.
  expect(screen.getByRole("button", { name: "Placing your order…" })).toBeTruthy();
  expect(screen.queryByText(/Order placed/)).toBeNull();
  expect(window.location.hash).toBe("#/checkout");

  // An answer that isn't one (a 500) is not taken as "not placed" either.
  wait.release(await json(500, { error: "INTERNAL_ERROR" }));
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t confirm whether your order was placed");
});

test("a successful placement goes to the order, quoting the confirmation exactly once", async () => {
  const { server, user } = await checkout();
  await user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  await user.click(placeButton());
  await screen.findByRole("heading", { level: 1, name: "Spice Room" });
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(window.location.hash).toBe(`#/orders/${orderUuid(1)}`);
  expect(posts(server)).toHaveLength(1);
  expect(posts(server)[0]!.body).toEqual({ confirmationId: "conf-1" });
  expect(server.state.cart.lines).toEqual({});
  await waitFor(() => expect(screen.queryByRole("link", { name: /^Cart, / })).toBeNull());
});

test("duplicate clicks send one request", async () => {
  const { server, user } = await checkout();
  await user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  const wait = deferred();
  server.next("POST /orders", wait.answer);
  const button = placeButton();
  button.click();
  button.click();
  button.click();
  expect(posts(server)).toHaveLength(1);
  await waitFor(() => expect(button.disabled).toBe(true));
  expect(posts(server)).toHaveLength(1);
  wait.release(await json(500, {}));
});

test("exactly ₹2,000 needs one agreement; one rupee more needs a second, in a dialog", async () => {
  const exact = await checkout({ D3: 1 }, (s) => (s.state.prices.D3 = 2000));
  await exact.user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  await exact.user.click(placeButton());
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("above ₹2,000, nothing is ordered until the second confirmation", async () => {
  const { server, user } = await checkout({ D3: 1 }, (s) => (s.state.prices.D3 = 2001));
  await user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  await user.click(placeButton());
  const dialog = await screen.findByRole("alertdialog", { name: "Confirm a high-value order" });
  expect(dialog.textContent).toContain("₹2001");
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Go back" }));
  expect(posts(server)).toHaveLength(0);

  await user.keyboard("{Escape}");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(posts(server)).toHaveLength(0);

  await user.click(placeButton());
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /Yes, place/ }));
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(posts(server)).toHaveLength(1);
});

test("a confirmation that has gone stale is refused by the server and a new review is offered", async () => {
  const { server, user } = await checkout();
  await user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  server.state.cart.lines.D2 = 5; // the cart moved on after the review
  await user.click(placeButton());
  expect((await screen.findByRole("alert")).textContent).toContain("changed after you reviewed it");
  expect(server.state.orders).toHaveLength(0);

  await user.click(screen.getByRole("button", { name: "Review again" }));
  await screen.findByText("₹950"); // 200 + 5 × 150
  expect(server.of("POST", "/orders/preview")).toHaveLength(2);
  expect(placeButton().disabled).toBe(true); // the agreement does not carry over
});

test("a price that changed is shown when reviewing again", async () => {
  const { server, user } = await checkout({ D1: 1 });
  await user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  server.state.prices.D1 = 130;
  await user.click(placeButton());
  await screen.findByText(/changed after you reviewed it/);
  await user.click(screen.getByRole("button", { name: "Review again" }));
  expect((await screen.findByText(/Prices changed since your last review/)).textContent).toContain("Idli ₹100 → ₹130");
  expect(screen.getByText("₹130", { selector: ".review-total span:last-child" })).toBeTruthy();
});

test("an expired confirmation is refused, and a review that has run out stops offering the button", async () => {
  const { server, user } = await checkout();
  await user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  server.state.confirmations["conf-1"].expiresAt = Date.now() - 1; // expired on the server, though the page's clock disagrees
  await user.click(placeButton());
  expect((await screen.findByRole("alert")).textContent).toContain("This review expired");
  expect(server.state.orders).toHaveLength(0);
});

test("a review that expires on the page's own clock cannot be used", async () => {
  const server = shop();
  server.state.previewTtlMs = -1000;
  server.fill({ D1: 1 });
  open("#/checkout");
  render(<App />);
  expect((await screen.findByRole("alert")).textContent).toContain("This review has expired");
  expect(screen.queryByRole("button", { name: /^Place order/ })).toBeNull();
  server.state.previewTtlMs = 600_000;
  await userEvent.setup().click(screen.getByRole("button", { name: "Review again" }));
  await screen.findByRole("checkbox", { name: /I’ve checked the items/ });
});

test("when the answer is lost, nothing is claimed; checking again recovers the one order, never a second", async () => {
  const { server, user } = await checkout();
  await user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  server.state.dropNextPlacement = true; // the server places it; the answer never arrives
  await user.click(placeButton());

  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t confirm whether your order was placed");
  expect(screen.queryByRole("button", { name: /^Place order/ })).toBeNull();
  expect(server.state.orders).toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(window.location.hash).toBe(`#/orders/${orderUuid(1)}`);
  expect(server.state.orders).toHaveLength(1);
  expect(posts(server).map((c) => c.body.confirmationId)).toEqual(["conf-1", "conf-1"]);
});

test("a plain network failure before the server saw anything can be checked again and then places once", async () => {
  const { server, user } = await checkout();
  await user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  server.next("POST /orders", () => Promise.reject(new TypeError("Failed")));
  await user.click(placeButton());
  await screen.findByText(/couldn’t confirm whether your order was placed/);
  expect(server.state.orders).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByText("Order placed", { selector: ".status-badge" });
  expect(server.state.orders).toHaveLength(1);
});

test("refusals at checkout give the server's reason with a way to fix it", async () => {
  for (const [code, text, link] of [
    ["RESTAURANT_CLOSED", "closed right now", "Back to cart"],
    ["CITY_REQUIRED", "Set your city", "Open profile"],
    ["BUDGET_EXCEEDED", "over your budget", "Back to cart"],
  ] as const) {
    const server = shop();
    server.fill({ D1: 1 });
    server.state.checkoutBlock = code;
    open("#/checkout");
    const { unmount } = render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(text);
    expect(within(alert).getByRole("link", { name: link })).toBeTruthy();
    expect(server.state.orders).toHaveLength(0);
    unmount();
  }
});

test("an empty cart, a network failure and a 429 on the review each say so, and retry works", async () => {
  const empty = shop();
  open("#/checkout");
  const first = render(<App />);
  expect((await screen.findByRole("alert")).textContent).toContain("Your cart is empty");
  first.unmount();

  const server = shop();
  server.fill({ D1: 1 });
  server.next("POST /orders/preview", () => Promise.reject(new TypeError("Failed")));
  server.next("POST /orders/preview", () => json(429, { error: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 8 }));
  render(<App />);
  const user = userEvent.setup();
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t reach the server");
  await user.click(screen.getByRole("button", { name: "Review again" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("about 8 seconds"));
  await user.click(screen.getByRole("button", { name: "Review again" }));
  await screen.findByRole("checkbox", { name: /I’ve checked the items/ });
  void empty;
});

test("when the session ends while placing, the user is signed out and nothing is claimed", async () => {
  const { server, user } = await checkout();
  await user.click(screen.getByRole("checkbox", { name: /I’ve checked the items/ }));
  server.state.session = false;
  await user.click(placeButton());
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(screen.getAllByRole("alert").some((a) => a.textContent?.includes("session has expired"))).toBe(true);
  expect(screen.queryByText("Order placed")).toBeNull();
});

test("a missing address is pointed out", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  open("#/checkout");
  render(<App />);
  expect((await screen.findByText(/haven’t saved a delivery address/)).textContent).toContain("Add one in your profile");
});

function seed(server: ReturnType<typeof shop>) {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 25, 10, m)).toISOString();
  const item = { dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 };
  server.state.orders = [
    { orderId: "00000000-0000-4000-9000-000000000002", restaurant: { id: "R1", name: "Spice Room" }, status: "PREPARING", items: [item], total: 200, etaMinutes: 40, address: "12 Lake Rd", placedAt: at(20), timeline: [{ status: "PLACED", at: at(20) }, { status: "ACCEPTED", at: at(25) }, { status: "PREPARING", at: at(30) }] },
    { orderId: "00000000-0000-4000-9000-000000000001", restaurant: { id: "R2", name: "Dum House" }, status: "DELIVERED", items: [{ ...item, name: "Biryani", quantity: 1, lineTotal: 100 }], total: 100, etaMinutes: 20, address: null, placedAt: at(0), timeline: ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"].map((status, i) => ({ status, at: at(i * 5) })) },
  ];
}

test("order history lists the server's orders with status, total and time", async () => {
  const server = shop();
  seed(server);
  open("#/orders");
  render(<App />);
  await screen.findByText("Being prepared");
  const list = within(document.querySelector(".order-list") as HTMLElement);
  expect(list.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Spice Room", "Dum House"]);
  expect(list.getByText("Being prepared")).toBeTruthy();
  expect(list.getByText("Delivered")).toBeTruthy();
  expect(list.getByText("2 × Idli")).toBeTruthy();
  const link = list.getByRole("link", { name: /^Spice Room, order from/ });
  expect(link.getAttribute("href")).toBe("#/orders/00000000-0000-4000-9000-000000000002");
});

test("no orders, a failed load and a retry", async () => {
  const server = shop();
  server.next("GET /orders", () => json(500, { error: "INTERNAL_ERROR" }));
  open("#/orders");
  render(<App />);
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t load your orders");
  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("heading", { name: "No orders yet" });
});

test("tracking shows the recorded steps with times, and the steps still to come without any", async () => {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  render(<App />);
  const steps = within(await screen.findByRole("list", { name: "Order progress" })).getAllByRole("listitem");
  expect(steps.map((s) => s.querySelector(".step-name")!.textContent!.replace(" (not reached yet)", ""))).toEqual([
    "Order placed", "Accepted by the restaurant", "Being prepared", "Out for delivery", "Delivered",
  ]);
  expect(steps.map((s) => s.querySelector("time") !== null)).toEqual([true, true, true, false, false]);
  expect(steps[2]!.getAttribute("aria-current")).toBe("step");
  expect(steps[3]!.textContent).toContain("not reached yet");
  expect(screen.getByText(/simulated order/)).toBeTruthy();
  expect(screen.getByText(/estimate of 40 min was made when the order was placed/)).toBeTruthy();
  expect(screen.getByText("12 Lake Rd")).toBeTruthy();
});

test("status is refreshed from the server, by button and on a timer, and only as far as the server says", async () => {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(<App />);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await screen.findByRole("list", { name: "Order progress" });

  server.advance("00000000-0000-4000-9000-000000000002", "OUT_FOR_DELIVERY");
  await user.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() => expect(screen.getAllByText("Out for delivery").length).toBeGreaterThan(0));
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
  expect(screen.getByText(/can’t be cancelled.*already out for delivery/)).toBeTruthy();

  const reads = server.of("GET", "/orders/00000000-0000-4000-9000-000000000002").length;
  server.advance("00000000-0000-4000-9000-000000000002", "DELIVERED");
  await act(async () => void (await vi.advanceTimersByTimeAsync(15_500)));
  await waitFor(() => expect(server.of("GET", "/orders/00000000-0000-4000-9000-000000000002").length).toBeGreaterThan(reads));
  await screen.findByText(/already been delivered/);

  // A delivered order is final, so polling stops.
  const after = server.of("GET", "/orders/00000000-0000-4000-9000-000000000002").length;
  await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
  expect(server.of("GET", "/orders/00000000-0000-4000-9000-000000000002").length).toBe(after);
});

test("a refresh that fails keeps the last status and says so", async () => {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });
  server.next("GET /orders/00000000-0000-4000-9000-000000000002", () => Promise.reject(new TypeError("Failed")));
  await user.click(screen.getByRole("button", { name: "Refresh status" }));
  expect((await screen.findByRole("alert")).textContent).toContain("last status we received");
  expect(screen.getByRole("list", { name: "Order progress" })).toBeTruthy();
});

test("cancelling asks first, then shows what the server returns", async () => {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });

  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  const dialog = screen.getByRole("alertdialog", { name: "Cancel this order?" });
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Keep order" }));
  await user.click(within(dialog).getByRole("button", { name: "Keep order" }));
  expect(server.of("POST", "/orders/00000000-0000-4000-9000-000000000002/cancel")).toHaveLength(0);

  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel order" }));
  await waitFor(() => expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0));
  expect(server.state.orders[0].status).toBe("CANCELLED");
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
  expect(within(screen.getByRole("list", { name: "Order progress" })).getAllByRole("listitem").map((l) => l.textContent)).toHaveLength(4);
});

test("an order that moved on while deciding is not cancelled, and the page explains why", async () => {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000002");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "Order progress" });
  await user.click(screen.getByRole("button", { name: "Cancel order" }));
  server.advance("00000000-0000-4000-9000-000000000002", "OUT_FOR_DELIVERY"); // the simulation moves on behind the dialog
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel order" }));

  await waitFor(() => expect(screen.getAllByText(/can’t be cancelled any more/).length).toBeGreaterThan(0));
  expect(screen.getAllByText(/already out for delivery/).length).toBeGreaterThan(0);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(server.state.orders[0].status).toBe("OUT_FOR_DELIVERY");
});

test("delivered and cancelled orders say why they can't be cancelled; unknown orders are not found", async () => {
  const server = shop();
  seed(server);
  open("#/orders/00000000-0000-4000-9000-000000000001");
  const { unmount } = render(<App />);
  await screen.findByRole("list", { name: "Order progress" });
  expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
  expect(screen.getByText(/It has already been delivered/)).toBeTruthy();
  expect(screen.getByText("No address was saved with this order")).toBeTruthy();
  unmount();

  open("#/orders/missing");
  render(<App />);
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t find that order");
});

test("the order list and order page need a session", async () => {
  shop({ session: false });
  open("#/orders");
  render(<App />);
  await screen.findByRole("heading", { name: "Welcome back" });
});

test("the readers refuse answers that break the contract", () => {
  const order = { orderId: "00000000-0000-4000-9000-000000000009", restaurant: { id: "R", name: "R" }, status: "PLACED", items: [{ dishId: "D", name: "A", quantity: 1, unitPrice: 1, lineTotal: 1 }], total: 1, etaMinutes: 10, address: null, placedAt: "2026-01-01T00:00:00Z", timeline: [{ status: "PLACED", at: "2026-01-01T00:00:00Z" }] };
  expect(parseOrder(order).status).toBe("PLACED");
  expect(() => parseOrder({ ...order, status: "SHIPPED" })).toThrow();
  expect(() => parseOrder({ ...order, timeline: [{ status: "PLACED", at: "soon" }] })).toThrow();
  expect(() => parseOrder({ ...order, total: -1 })).toThrow();
  const preview = { confirmationId: "c", restaurant: { id: "R", name: "R" }, items: order.items, total: 1, etaMinutes: 10, address: null, expiresAt: "2026-01-01T00:10:00Z", requiresExtraConfirmation: false, effectiveRestrictions: { diet: null, allergens: [], maxTotal: null } };
  expect(parsePreview(preview).confirmationId).toBe("c");
  expect(() => parsePreview({ ...preview, requiresExtraConfirmation: "no" })).toThrow();
  expect(() => parsePreview({ ...preview, items: [] })).toThrow();
  expect(() => parsePreview({ ...preview, confirmationId: undefined })).toThrow();
});

test("checkout states that no fees or taxes are charged, and what the estimate covers", async () => {
  await checkout();
  expect(screen.getByText(/₹0 \(none are charged\)/)).toBeTruthy();
  expect(screen.getByText(/preparation time plus travel/)).toBeTruthy();
});
