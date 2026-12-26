import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { App } from "../src/App";
import { cancelOrder, getOrder, isOrderId, parseOrder } from "../src/api/orders";
import { json, orderUuid, shop } from "./shop";

/** One order-id contract, the backend's `z.uuid()`: every place an id is read or followed is checked against it. */
const open = (hash: string) => (window.location.hash = hash);
const GOOD = "00000000-0000-4000-9000-000000000001";
const MALFORMED = ["o-1", "", " " + GOOD, GOOD + " ", GOOD + "?x=1", "../orders", "00000000-0000-4000-c000-000000000001", "00000000-0000-0000-8000-000000000001", "0000000000004000900000000000001", "00000000-0000-4000-9000-00000000000g", "x".repeat(200), "<img>"];
const at = "2026-01-01T00:00:00Z";
const wire = (orderId: unknown) => ({ orderId, restaurant: { id: "R1", name: "Spice Room" }, status: "PLACED", items: [{ dishId: "D1", name: "Idli", quantity: 1, unitPrice: 100, lineTotal: 100 }], total: 100, etaMinutes: 40, address: null, placedAt: at, timeline: [{ status: "PLACED", at }] });

test("the contract accepts what the backend's z.uuid() accepts, and nothing else", () => {
  for (const ok of [GOOD, orderUuid(7), "123E4567-E89B-12D3-A456-426614174000", "00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff"]) expect(isOrderId(ok)).toBe(true);
  for (const bad of MALFORMED) expect(isOrderId(bad), JSON.stringify(bad)).toBe(false);
  for (const bad of [undefined, null, 5, {}, [GOOD]]) expect(isOrderId(bad)).toBe(false);
});

test.each(MALFORMED)("an order whose id is %j is refused by the reader", (id) => {
  expect(parseOrder(wire(GOOD)).orderId).toBe(GOOD);
  expect(() => parseOrder(wire(id))).toThrow();
});

test("reading or cancelling a malformed id never sends a request, and an answer for a different order is refused", async () => {
  const server = shop();
  for (const bad of MALFORMED) {
    await expect(getOrder(bad)).rejects.toMatchObject({ status: 404 });
    await expect(cancelOrder(bad)).rejects.toMatchObject({ status: 404 });
  }
  expect(server.calls).toHaveLength(0);
  server.next(`GET /orders/${GOOD}`, () => json(200, { order: wire(orderUuid(5)) }));
  await expect(getOrder(GOOD)).rejects.toMatchObject({ status: 200, code: "BAD_RESPONSE" });
  server.next(`POST /orders/${GOOD}/cancel`, () => json(200, { order: wire(orderUuid(5)) }));
  await expect(cancelOrder(GOOD)).rejects.toMatchObject({ status: 200, code: "BAD_RESPONSE" });
});

test.each(["o-1", "../cart", GOOD + "?x=1"])("a successful placement answer carrying the id %j is not followed", async (id) => {
  const server = shop();
  (server.state.profile as Record<string, unknown>).address = "12 Lake Rd";
  server.fill({ D1: 2 });
  open("#/checkout");
  render(<App />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("checkbox", { name: /I’ve checked the items/ }));
  server.next("POST /orders", () => json(201, { order: wire(id) }));
  await user.click(screen.getByRole("button", { name: /^Place order/ }));
  await screen.findByText(/couldn’t confirm whether your order was placed/); // an answer that isn't one: the order may exist
  expect(window.location.hash).toBe("#/checkout");
  expect(server.calls.filter((c) => /^\/orders\/[^/]+$/.test(c.path) && c.path !== "/orders/preview")).toHaveLength(0);
});

test.each(["o-1", "../cart", "00000000-0000-4000-c000-000000000001"])("opening #/orders/%s directly asks no one and says the order was not found", async (id) => {
  const server = shop();
  open(`#/orders/${encodeURIComponent(id)}`);
  render(<App />);
  await screen.findByText("We couldn’t find that order");
  expect(server.calls.filter((c) => c.path.startsWith("/orders"))).toHaveLength(0);
});

test("an order list or detail carrying a malformed id is an error, never a link", async () => {
  const server = shop();
  server.state.orders = [wire("o-9")];
  open("#/orders");
  render(<App />);
  await waitFor(() => expect(server.of("GET", "/orders")).toHaveLength(1));
  await screen.findByRole("alert");
  expect(document.querySelector('a[href*="o-9"]')).toBeNull();
});

test("the actual order ID is shown in the orders list and on the order page", async () => {
  const server = shop();
  server.state.orders = [wire(GOOD)];
  open("#/orders");
  render(<App />);
  expect((await screen.findAllByText(GOOD)).length).toBeGreaterThan(0);
  open(`#/orders/${GOOD}`);
  await screen.findByRole("heading", { level: 1, name: "Spice Room" }, { timeout: 4000 });
  expect(screen.getByText(GOOD)).toBeTruthy();
  expect(screen.getByText(/Order ID/)).toBeTruthy();
});
