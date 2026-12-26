import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { AuthProvider } from "../src/auth/AuthContext";
import { CartProvider } from "../src/cart/CartContext";
import { LiveCartRail } from "../src/cart/LiveCartRail";
import { shop } from "./shop";

const rendered = () =>
  render(
    <AuthProvider>
      <CartProvider>
        <LiveCartRail />
      </CartProvider>
    </AuthProvider>,
  );

test("the Genie rail shows the server's cart and budget, and its stepper and remove go through the cart API", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  rendered();
  const user = userEvent.setup();

  const rail = within(await screen.findByRole("region", { name: "Your cart" }));
  await rail.findByText("Idli");
  // The budget in force is the server's; the tracker only subtracts.
  expect(rail.getByText("₹100 / ₹500")).toBeTruthy();
  expect(rail.getByText("₹400 left")).toBeTruthy();
  expect(rail.getByRole("link", { name: /Review Order/ }).getAttribute("href")).toBe("#/checkout");

  await user.click(rail.getByRole("button", { name: "One more Idli" }));
  await rail.findByText("₹200 / ₹500");
  expect(rail.getByText("₹300 left")).toBeTruthy();

  await user.click(rail.getByRole("button", { name: "Remove Idli" }));
  await rail.findByText(/Nothing in your cart yet/);
  expect(rail.queryByText(/Budget Tracker/)).toBeNull();
});

test("with no tool activity the MCP card lists the eight tools and invents nothing", async () => {
  shop();
  rendered();
  const card = within(await screen.findByRole("region", { name: "MCP activity" }));
  expect(card.getAllByRole("listitem")).toHaveLength(8);
  expect(card.getByText("place_order")).toBeTruthy();
  expect(card.getByText("Ready for your confirmation")).toBeTruthy();
});
