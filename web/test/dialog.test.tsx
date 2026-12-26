import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { App } from "../src/App";
import { deferred, json, shop } from "./shop";

/** A high-value checkout, so the confirmation dialog opens; the placement request is held until released. */
async function busyDialog() {
  const server = shop();
  (server.state.profile as Record<string, unknown>).address = "12 Lake Rd";
  server.state.prices.D1 = 1500;
  server.fill({ D1: 2, D2: 1 });
  window.location.hash = "#/checkout";
  render(<App />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("checkbox", { name: /I’ve checked the items/ }));
  await user.click(screen.getByRole("button", { name: /^Place order/ }));
  const dialog = await screen.findByRole("alertdialog", { name: "Confirm a high-value order" });
  const wait = deferred();
  server.next("POST /orders", wait.answer);
  return { server, user, dialog, wait };
}

test("a confirmation dialog traps Tab and Shift+Tab between its two buttons", async () => {
  const { user, dialog } = await busyDialog();
  const goBack = within(dialog).getByRole("button", { name: "Go back" });
  const yes = within(dialog).getByRole("button", { name: /Yes, place/ });
  expect(document.activeElement).toBe(goBack); // the safe choice has focus first
  await user.tab();
  expect(document.activeElement).toBe(yes);
  await user.tab();
  expect(document.activeElement).toBe(goBack); // wraps, never reaches the page behind
  await user.tab({ shift: true });
  expect(document.activeElement).toBe(yes);
});

/** The cancel dialog stays open while its request is out, so it is the one that is busy. */
async function busyCancel() {
  const server = shop();
  const at = new Date(Date.UTC(2026, 11, 25, 10, 20)).toISOString();
  const item = { dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 };
  server.state.orders = [{ orderId: "00000000-0000-4000-9000-000000000002", restaurant: { id: "R1", name: "Spice Room" }, status: "PREPARING", items: [item], total: 200, etaMinutes: 40, address: "12 Lake Rd", placedAt: at, timeline: [{ status: "PLACED", at }, { status: "PREPARING", at }] }];
  window.location.hash = "#/orders/00000000-0000-4000-9000-000000000002";
  render(<App />);
  const user = userEvent.setup();
  const opener = await screen.findByRole("button", { name: "Cancel order" });
  await user.click(opener);
  const dialog = await screen.findByRole("alertdialog");
  const wait = deferred();
  server.next("POST /orders/00000000-0000-4000-9000-000000000002/cancel", wait.answer);
  await user.click(within(dialog).getByRole("button", { name: "Cancel order" }));
  await waitFor(() => expect((within(dialog).getByRole("button", { name: "Working…" }) as HTMLButtonElement).disabled).toBe(true));
  return { server, user, dialog, wait, order: server.state.orders[0] };
}

test("while the request is pending and both buttons are disabled, focus stays on the dialog for Tab and Shift+Tab", async () => {
  const { user, dialog, wait, server, order } = await busyCancel();
  expect((within(dialog).getByRole("button", { name: "Keep order" }) as HTMLButtonElement).disabled).toBe(true);

  // Focus is held on the dialog itself, which is focusable as a fallback.
  expect(document.activeElement).toBe(dialog);
  expect(dialog.getAttribute("tabindex")).toBe("-1");
  for (const shift of [false, true, false]) {
    await user.tab({ shift });
    expect(document.activeElement).toBe(dialog);
    expect(dialog.contains(document.activeElement)).toBe(true);
  }
  // Even if focus was lost to the page, Tab brings it back instead of walking behind the dialog.
  (document.activeElement as HTMLElement).blur();
  expect(document.activeElement).toBe(document.body);
  await user.tab();
  expect(document.activeElement).toBe(dialog);

  // Escape does not dismiss a request that is in flight, and the dialog is still there.
  await user.keyboard("{Escape}");
  expect(screen.getByRole("alertdialog")).toBe(dialog);
  expect(server.of("POST", "/orders/00000000-0000-4000-9000-000000000002/cancel")).toHaveLength(1);

  // When the answer arrives the dialog goes, and focus lands on the order heading, not in the dead document.
  order.status = "CANCELLED";
  order.timeline.push({ status: "CANCELLED", at: new Date().toISOString() });
  wait.release(await json(200, { order }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1, name: "Spice Room" })));
});

test("Shift+Tab from the dialog also stays inside when focus starts on the disabled confirm button's position", async () => {
  const { user, dialog } = await busyCancel();
  await user.tab({ shift: true });
  expect(dialog.contains(document.activeElement)).toBe(true);
  await user.tab({ shift: true });
  expect(dialog.contains(document.activeElement)).toBe(true);
});

test("Escape closes an idle confirmation dialog and focus returns to where it was", async () => {
  const { user, dialog } = await busyDialog();
  expect(dialog).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Place order/ }));
});
