import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../src/App";

const dish = (id: string, name: string, rating: number) => ({
  id, name, price: 240, vegType: "veg", jainFriendly: false, spiceLevel: 2, allergens: [], prepMinutes: 20, rating,
});
const restaurant = (id: string, name: string) => ({
  id, name, city: "Bengaluru", cuisine: "South Indian", rating: 4.4, isOpen: true, openHours: "10:00-23:00", priceBand: 2,
  matchingDishCount: 1, dishes: [dish(`${id}-d`, `${name} special`, 4.9)],
});
const page = (restaurants: object[], extra: object = {}) => ({ city: "Bengaluru", total: restaurants.length, nextOffset: null, restaurants, ...extra });
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const FIRST = page([restaurant("R001", "Spice Room")], { total: 25, nextOffset: 12 });
const SECOND = page([restaurant("R013", "Second Page")], { total: 25, nextOffset: 24 });

/** Page requests wait on `gate` when it is set, so the loading state can be observed. */
function serve(answer: (offset: string) => unknown, gate?: () => Promise<void>) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/auth/")) return json(401, { error: "UNAUTHENTICATED" });
    await gate?.();
    const body = answer(new URL(url, "http://x").searchParams.get("offset") ?? "0");
    return json(200, body);
  }));
}

const rawScroll = () => window.scrollTo as unknown as ReturnType<typeof vi.fn>;
/** Only the options-form calls: the router's own `scrollTo(0, y)` on route changes is not under test. */
const scrolls = () => rawScroll().mock.calls.filter(([first]) => typeof first === "object").map(([first]) => first as ScrollToOptions);
/** jsdom has no layout: say where matching elements are, whenever they are measured (they are re-created by each page). */
const placeAt = (selector: string, top: number) => {
  const original = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.matches(selector) ? ({ top, height: 0 } as DOMRect) : original.call(this);
  });
};
const dishesTop = (top: number) => placeAt("#restaurants-title", top);

beforeEach(() => {
  rawScroll().mockClear();
  vi.spyOn(document.documentElement, "scrollTop", "get").mockReturnValue(0);
  Object.defineProperty(window, "scrollY", { value: 1000, configurable: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("Next scrolls to the Restaurants heading after the new page renders, not to the hero", async () => {
  serve((offset) => (offset === "12" ? SECOND : FIRST));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Spice Room, view menu" });
  expect(scrolls()).toHaveLength(0); // initial load never scrolls

  dishesTop(-600);
  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("heading", { name: "Second Page, view menu" });
  await waitFor(() => expect(scrolls()).toHaveLength(1));
  const arg = scrolls()[0]!;
  expect(arg.top).toBe(1000 - 600 - 12); // section top in the document, with the sticky-bar gap
  expect(arg.top).toBeGreaterThan(0);
  expect(arg.behavior).toBe("smooth");
});

test("Previous scrolls the same way", async () => {
  serve((offset) => (offset === "12" ? SECOND : FIRST));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Spice Room, view menu" });
  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("heading", { name: "Second Page, view menu" });
  await waitFor(() => expect(scrolls()).toHaveLength(1));
  rawScroll().mockClear();

  dishesTop(-300);
  await user.click(screen.getByRole("button", { name: "Previous" }));
  await screen.findByRole("heading", { name: "Spice Room, view menu" });
  await waitFor(() => expect(scrolls()).toHaveLength(1));
  expect(scrolls()[0]!.top).toBe(1000 - 300 - 12);
});

test("the scroll waits for the new page: none while loading, and one for rapid repeated clicks", async () => {
  let release!: () => void;
  let gate: Promise<void> | null = null;
  serve((offset) => (offset === "12" ? SECOND : FIRST), () => gate ?? Promise.resolve());
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Spice Room, view menu" });

  gate = new Promise<void>((resolve) => (release = resolve));
  const next = screen.getByRole("button", { name: "Next" });
  await user.click(next);
  await screen.findByText("Loading restaurants");
  expect(scrolls()).toHaveLength(0);
  await user.click(next).catch(() => undefined); // gone or disabled while loading; must not queue extra scrolls

  release();
  await screen.findByRole("heading", { name: "Second Page, view menu" });
  await waitFor(() => expect(scrolls()).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 30));
  expect(scrolls()).toHaveLength(1);
});

test("reduced motion scrolls without animation", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
  serve((offset) => (offset === "12" ? SECOND : FIRST));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Spice Room, view menu" });
  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("heading", { name: "Second Page, view menu" });
  await waitFor(() => expect(scrolls()).toHaveLength(1));
  expect(scrolls()[0]!.behavior).toBe("auto");
});

test("an empty page still lands on the results, and filter changes never scroll", async () => {
  serve((offset) => (offset === "12" ? page([], { total: 0 }) : FIRST));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Spice Room, view menu" });

  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("heading", { name: "Nothing matches" });
  await waitFor(() => expect(scrolls()).toHaveLength(1));
  rawScroll().mockClear();

  await user.click(screen.getByRole("button", { name: "Biryani" }));
  await screen.findByRole("heading", { name: "Nothing matches" }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 30));
  expect(scrolls()).toHaveLength(0);
});

const CITY_PAGE = (city: string, name: string) => ({ ...page([restaurant(`${city}1`, name)]), city });

test("changing the city loads it, starts at page 1 and scrolls to the top-rated dishes once it has rendered", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/auth/")) return json(401, { error: "UNAUTHENTICATED" });
    const q = new URL(url, "http://x").searchParams;
    return json(200, q.get("city") === "Pune" ? CITY_PAGE("Pune", "Pune Place") : q.get("offset") === "12" ? SECOND : FIRST);
  }));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Spice Room, view menu" });
  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("heading", { name: "Second Page, view menu" });
  await waitFor(() => expect(scrolls()).toHaveLength(1));
  rawScroll().mockClear();

  placeAt(".discover-dishes", -800);
  await user.selectOptions(screen.getByLabelText("City"), "Pune");
  await screen.findByRole("heading", { name: "Pune Place, view menu" });
  const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map(([u]) => new URL(String(u), "http://x")).filter((u) => u.pathname.includes("restaurants"));
  expect(Object.fromEntries(calls.at(-1)!.searchParams)).toMatchObject({ city: "Pune", offset: "0" });
  await waitFor(() => expect(scrolls()).toHaveLength(1));
  expect(scrolls()[0]!.top).toBe(1000 - 800 - 12);
  expect(screen.getByText(/Best-rated dishes in Pune/)).toBeTruthy();
});

test("a slow answer for an earlier city never overrides a newer one, and the page scrolls once", async () => {
  let releasePune!: () => void;
  const slowPune = new Promise<void>((resolve) => (releasePune = resolve));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/auth/")) return json(401, { error: "UNAUTHENTICATED" });
    const city = new URL(url, "http://x").searchParams.get("city");
    if (city === "Pune") {
      await slowPune; // ignores the abort on purpose, like a proxy that already has the answer
      return json(200, CITY_PAGE("Pune", "Pune Place"));
    }
    return json(200, city === "Mumbai" ? CITY_PAGE("Mumbai", "Mumbai Place") : FIRST);
  }));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Spice Room, view menu" });
  rawScroll().mockClear();

  await user.selectOptions(screen.getByLabelText("City"), "Pune");
  await user.selectOptions(screen.getByLabelText("City"), "Mumbai");
  await screen.findByRole("heading", { name: "Mumbai Place, view menu" });
  await waitFor(() => expect(scrolls()).toHaveLength(1));
  releasePune();
  await new Promise((r) => setTimeout(r, 40));
  expect(screen.queryByRole("heading", { name: "Pune Place, view menu" })).toBeNull();
  expect(screen.getByRole("heading", { name: "Restaurants in Mumbai" })).toBeTruthy();
  expect(scrolls()).toHaveLength(1);
});

test("a city change does not scroll while its results are still loading", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/auth/")) return json(401, { error: "UNAUTHENTICATED" });
    if (new URL(url, "http://x").searchParams.get("city") === "Pune") {
      await gate;
      return json(200, CITY_PAGE("Pune", "Pune Place"));
    }
    return json(200, FIRST);
  }));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Spice Room, view menu" });
  rawScroll().mockClear();
  await user.selectOptions(screen.getByLabelText("City"), "Pune");
  await screen.findByText("Loading restaurants");
  expect(scrolls()).toHaveLength(0);
  release();
  await screen.findByRole("heading", { name: "Pune Place, view menu" });
  await waitFor(() => expect(scrolls()).toHaveLength(1));
});
