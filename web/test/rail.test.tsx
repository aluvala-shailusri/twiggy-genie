import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { App } from "../src/App";
import { shop } from "./shop";

const open = (hash: string) => (window.location.hash = hash);

test("the rail shows the server's cart and budget, and its stepper and remove go through the cart API", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  open("#/");
  render(<App />);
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
  open("#/");
  render(<App />);
  const card = within(await screen.findByRole("region", { name: "MCP activity" }));
  expect(card.getAllByRole("listitem")).toHaveLength(8);
  expect(card.getByText("place_order")).toBeTruthy();
  expect(card.getByText("Ready for your confirmation")).toBeTruthy();
});

test("searching from another page opens discovery with the search applied", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  open("#/cart");
  render(<App />);
  await screen.findByRole("heading", { name: /Your cart|Cart/ });
  await userEvent.setup().type(screen.getByRole("searchbox", { name: "Search restaurants and dishes" }), "dosa");
  expect(window.location.hash).toBe("#/");
  expect((screen.getByRole("searchbox", { name: "Search restaurants and dishes" }) as HTMLInputElement).value).toBe("dosa");
});
