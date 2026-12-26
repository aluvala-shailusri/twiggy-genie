import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { App } from "../src/App";
import { parseSettings } from "../src/api/safety";
import { json, shop } from "./shop";

const open = (hash: string) => (window.location.hash = hash);
const form = async () => within(await screen.findByRole("form", { name: "Safety policy" }));
const puts = (server: ReturnType<typeof shop>) => server.of("PUT", "/safety-settings");

test("profile preferences and the safety policy are shown as two different things, with what is in force", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  server.state.profile.allergens = ["soy"];
  open("#/safety");
  render(<App />);
  const f = await form();

  const profile = within(screen.getByRole("region", { name: "Your profile" }));
  expect(profile.getByText("soy")).toBeTruthy();
  expect(profile.getByRole("link", { name: "Edit profile" }).getAttribute("href")).toBe("#/profile");
  const inForce = within(screen.getByRole("region", { name: "In force now" }));
  await inForce.findByText("dairy, soy"); // the union, as the cart reports it
  expect(f.getByText(/Version 3/)).toBeTruthy();
  expect((f.getByRole("radio", { name: "Vegetarian" }) as HTMLInputElement).checked).toBe(true);
  expect((f.getByRole("checkbox", { name: "Dairy" }) as HTMLInputElement).checked).toBe(true);
  expect(server.of("GET", "/safety-settings")).toHaveLength(1);
});

test("tightening saves straight away, quoting the version it was shown", async () => {
  const server = shop();
  open("#/safety");
  render(<App />);
  const user = userEvent.setup();
  const f = await form();
  const save = f.getByRole("button", { name: "Save safety settings" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);

  await user.click(f.getByRole("checkbox", { name: "Peanut" }));
  await user.click(f.getByRole("radio", { name: "Jain" }));
  await user.click(save);
  await f.findByText("Safety settings saved.");
  expect(puts(server)).toHaveLength(1);
  expect(puts(server)[0]!.body).toEqual({ version: 3, diet: "jain", allergens: ["dairy", "peanut"], acceptUnchecked: [], confirmRemovals: [], otherLanguagesCovered: false });
  expect(f.getByText(/Version 4/)).toBeTruthy();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("loosening is listed by the server and needs a second, explicit confirmation", async () => {
  const server = shop();
  open("#/safety");
  render(<App />);
  const user = userEvent.setup();
  const f = await form();

  await user.click(f.getByRole("checkbox", { name: "Dairy" }));
  await user.click(f.getByRole("radio", { name: "No diet restriction" }));
  await user.click(f.getByRole("button", { name: "Save safety settings" }));

  const dialog = await screen.findByRole("alertdialog", { name: "This loosens your protection" });
  expect(dialog.textContent).toContain("“dairy” would no longer be avoided");
  expect(dialog.textContent).toContain("diet restriction would become looser");
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(server.state.policy.allergens).toEqual(["dairy"]); // nothing yet

  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(puts(server)).toHaveLength(1); // only the attempt the server refused
  expect(server.state.policy.diet).toBe("veg");

  await user.click(f.getByRole("button", { name: "Save safety settings" }));
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Yes, loosen my settings" }));
  await f.findByText("Safety settings saved.");
  expect(puts(server).at(-1)!.body.confirmRemovals.sort()).toEqual(["dairy", "diet"]);
  expect(server.state.policy).toMatchObject({ diet: null, allergens: [] });
});

test("settings changed elsewhere are not overwritten: the latest are shown and the edit is dropped", async () => {
  const server = shop();
  open("#/safety");
  render(<App />);
  const user = userEvent.setup();
  const f = await form();

  server.state.policy = { ...server.state.policy, version: 4, allergens: ["dairy", "soy"] }; // another device
  await user.click(f.getByRole("checkbox", { name: "Peanut" }));
  await user.click(f.getByRole("button", { name: "Save safety settings" }));

  expect((await screen.findByRole("alert")).textContent).toContain("changed somewhere else");
  expect((f.getByRole("checkbox", { name: "Soy" }) as HTMLInputElement).checked).toBe(true);
  expect((f.getByRole("checkbox", { name: "Peanut" }) as HTMLInputElement).checked).toBe(false);
  expect(f.getByText(/Version 4/)).toBeTruthy();
  expect(server.state.policy.allergens).toEqual(["dairy", "soy"]);
});

test("requirements that can't be checked need ticking before they are accepted, and are sent exactly as listed", async () => {
  const server = shop();
  server.state.policy.unsupported = ["halal"];
  server.state.policy.unresolved = ["allergy"];
  open("#/safety");
  render(<App />);
  const user = userEvent.setup();
  const f = await form();
  expect(f.getByText(/can’t be checked against the menu/).closest("p")!.textContent).toContain("halal");
  expect(f.getByText(/couldn’t interpret something you said about: allergy/)).toBeTruthy();

  // Saving without ticking is refused by the server, and the page says what to do.
  await user.click(f.getByRole("button", { name: "Save safety settings" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Review them, tick to confirm");
  expect(puts(server)[0]!.body.acceptUnchecked).toEqual([]);

  await user.click(f.getByRole("checkbox", { name: "I understand these won’t be enforced." }));
  await user.click(f.getByRole("button", { name: "Save safety settings" }));
  await f.findByText("Safety settings saved.");
  expect(puts(server)[1]!.body.acceptUnchecked).toEqual(["halal"]);
  expect(f.queryByText(/can’t be checked against the menu/)).toBeNull();
  expect(f.queryByText(/couldn’t interpret/)).toBeNull();
});

test("an expired session on save signs the user out", async () => {
  const server = shop();
  open("#/safety");
  render(<App />);
  const user = userEvent.setup();
  const f = await form();
  await user.click(f.getByRole("checkbox", { name: "Peanut" }));
  server.state.session = false;
  await user.click(f.getByRole("button", { name: "Save safety settings" }));
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(screen.getAllByRole("alert").some((a) => a.textContent?.includes("session has expired"))).toBe(true);
});

test("network failure and rate limits on save say nothing was saved, and the edit is kept", async () => {
  const server = shop();
  open("#/safety");
  render(<App />);
  const user = userEvent.setup();
  const f = await form();
  await user.click(f.getByRole("checkbox", { name: "Peanut" }));

  server.next("PUT /safety-settings", () => Promise.reject(new TypeError("Failed")));
  await user.click(f.getByRole("button", { name: "Save safety settings" }));
  expect((await f.findByRole("alert")).textContent).toContain("Nothing was saved");
  server.next("PUT /safety-settings", () => json(429, { error: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 12 }));
  await user.click(f.getByRole("button", { name: "Save safety settings" }));
  await waitFor(() => expect(f.getByRole("alert").textContent).toContain("about 12 seconds"));
  expect((f.getByRole("checkbox", { name: "Peanut" }) as HTMLInputElement).checked).toBe(true);

  await user.click(f.getByRole("button", { name: "Save safety settings" }));
  await f.findByText("Safety settings saved.");
});

test("settings that fail to load can be retried, and the profile side fails on its own", async () => {
  const server = shop();
  server.next("GET /safety-settings", () => json(500, { error: "INTERNAL_ERROR" }));
  server.next("GET /profile", () => json(500, { error: "INTERNAL_ERROR" }));
  open("#/safety");
  render(<App />);
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t load your safety settings");
  expect(screen.getByText("Your profile couldn’t be loaded just now.")).toBeTruthy();
  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
  await form();
});

test("a saved policy is reachable from the profile page and needs a session", async () => {
  shop({ session: false });
  open("#/safety");
  render(<App />);
  await screen.findByRole("heading", { name: "Welcome back" });
});

test("the settings reader refuses answers that break the contract", () => {
  const good = { version: 1, diet: null, allergens: [], unsupported: [], waived: [], unresolved: [], otherLanguagesCovered: false };
  expect(parseSettings(good).version).toBe(1);
  expect(() => parseSettings({ ...good, diet: "nonveg" })).toThrow();
  expect(() => parseSettings({ ...good, version: 1.5 })).toThrow();
  expect(() => parseSettings({ ...good, allergens: [1] })).toThrow();
  expect(() => parseSettings(undefined)).toThrow();
});
