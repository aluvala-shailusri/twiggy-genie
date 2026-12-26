import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { missingSetup, SetupPrompt } from "../src/profile/SetupPrompt";

const profile = (extra: object = {}) => ({ fullName: null, address: null, city: null, diet: null, allergens: [], defaultBudget: null, ...extra });
const serve = (body: object) =>
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ profile: body }), { status: 200, headers: { "content-type": "application/json" } }))));

test("a new profile is told what is needed and what only helps", () => {
  expect(missingSetup(profile())).toEqual({ required: ["your city", "your diet"], optional: ["a delivery address", "a budget"] });
  expect(missingSetup(profile({ city: "Pune", diet: "veg", address: "1 Road", defaultBudget: 300 }))).toEqual({ required: [], optional: [] });
});

test("the prompt names the missing city and diet and links to the profile", async () => {
  serve(profile());
  render(<SetupPrompt />);
  const region = await screen.findByRole("region", { name: "Finish setting up" });
  expect(region.textContent).toContain("your city and your diet");
  expect(region.textContent).toContain("optional");
  expect(screen.getByRole("link", { name: "Open profile" }).getAttribute("href")).toBe("#/profile");
});

test("nothing is shown once city, diet and address are set, or when the profile cannot be read", async () => {
  serve(profile({ city: "Pune", diet: "veg", address: "1 Road" }));
  const { container, unmount } = render(<SetupPrompt />);
  await new Promise((r) => setTimeout(r, 30));
  expect(container.textContent).toBe("");
  unmount();

  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}", { status: 500 }))));
  const again = render(<SetupPrompt />);
  await new Promise((r) => setTimeout(r, 30));
  expect(again.container.textContent).toBe("");
});
