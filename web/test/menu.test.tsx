import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { App } from "../src/App";
import { parseMenu } from "../src/api/catalog";
import { menuHref, parseRoute } from "../src/router";

const dish = (id: string, name: string, extra: object = {}) => ({
  id, name, price: 240, vegType: "veg", jainFriendly: true, spiceLevel: 3, allergens: ["dairy", "tree_nut"],
  prepMinutes: 20, rating: 4.6, ...extra,
});
const info = (extra: object = {}) => ({
  id: "R001", name: "Spice Room", city: "Pune", cuisine: "South Indian", rating: 4.4, isOpen: true,
  openHours: "10:00-23:00", priceBand: 3, ...extra,
});
const menu = (dishes: object[], extra: object = {}) => ({ restaurant: info(), total: dishes.length, nextOffset: null, dishes, ...extra });
const listing = {
  city: "Bengaluru", total: 1, nextOffset: null,
  restaurants: [{ ...info(), matchingDishCount: 1, dishes: [dish("D1", "Idli")] }],
};
const reply = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

/** Routes each request by path. Menu replies are used in order; the last repeats. */
function serve(menus: Array<() => Promise<Response>>, list: (url: string) => Promise<Response> = (url) => reply(200, { ...listing, city: new URL(url, "http://x").searchParams.get("city") })) {
  let n = 0;
  const fetch = vi.fn((url: string) =>
    url.startsWith("/api/auth/") ? reply(401, { error: "UNAUTHENTICATED" }) : /\/menu\?/.test(url) ? menus[Math.min(n++, menus.length - 1)]!() : list(url),
  );
  vi.stubGlobal("fetch", fetch);
  const urls = () => fetch.mock.calls.map(([url]) => new URL(url, "http://x")).filter((u) => !u.pathname.startsWith("/api/auth/"));
  return { urls, menuUrls: () => urls().filter((u) => u.pathname.endsWith("/menu")), listUrls: () => urls().filter((u) => !u.pathname.endsWith("/menu")) };
}
const ok = (body: unknown) => () => reply(200, body);
const open = (hash: string) => (window.location.hash = hash);

test("routes round-trip, including ids that need escaping", () => {
  expect(parseRoute("")).toEqual({ name: "home" });
  expect(parseRoute("#/restaurants/R001")).toEqual({ name: "menu", id: "R001" });
  expect(parseRoute(menuHref("a/b c"))).toEqual({ name: "menu", id: "a/b c" });
  expect(parseRoute("#/restaurants/%E0%A4%A")).toEqual({ name: "menu", id: "" });
  expect(parseRoute("#content")).toEqual({ name: "home" });
});

test("a restaurant card opens its menu from the public API, with the header facts", async () => {
  const api = serve([ok(menu([dish("D1", "Idli"), dish("D2", "Dosa", { jainFriendly: false })]))]);
  render(<App />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("link", { name: "Spice Room, view menu" }));

  const title = await screen.findByRole("heading", { level: 1, name: "Spice Room" });
  expect(window.location.hash).toBe("#/restaurants/R001");
  expect(api.menuUrls()[0]!.pathname).toBe("/api/public/restaurants/R001/menu");
  expect(Object.fromEntries(api.menuUrls()[0]!.searchParams)).toEqual({ limit: "24", offset: "0" });
  const header = title.closest("header")!;
  for (const text of ["South Indian", "Pune", "4.4", "Open for orders", "10:00–23:00", "₹₹₹"]) expect(header.textContent).toContain(text);
  expect(document.activeElement).toBe(title);
  expect(screen.getByText("Showing 1–2 of 2 dishes")).toBeTruthy();

  const cards = within(screen.getByText("Showing 1–2 of 2 dishes").closest("section")!).getAllByRole("button").filter((b) => b.hasAttribute("data-dish-id"));
  expect(cards).toHaveLength(2);
  expect(cards[0]!.textContent).toContain("Idli");
  expect(cards[0]!.textContent).toContain("₹240");
  expect(cards[0]!.textContent).toContain("Jain friendly");
  expect(cards[1]!.textContent).not.toContain("Jain friendly");
  expect(cards[0]!.textContent).toContain("Contains dairy, tree nut");
});

test("menu dishes without a confident photo match show a placeholder and nothing can be added from the list", async () => {
  serve([ok(menu([dish("D1", "Chef Special")]))]);
  open("#/restaurants/R001");
  const { container } = render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Spice Room" });

  expect(container.querySelector("main img")).toBeNull();
  expect(screen.queryAllByRole("button", { name: /^add/i })).toHaveLength(0);
});

test("the dish detail shows the same picture as its card, and the placeholder only when the card has none", async () => {
  serve([ok(menu([dish("D0001", "Gulab Jamun"), dish("D0002", "Chef Special")]))]);
  open("#/restaurants/R001");
  const { container } = render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Spice Room" });
  const user = userEvent.setup();
  const cardImg = container.querySelector('[data-dish-id="D0001"] img') as HTMLImageElement | null;
  expect(cardImg).not.toBeNull();
  await user.click(container.querySelector('[data-dish-id="D0001"]') as HTMLElement);
  const dialog = await screen.findByRole("dialog");
  const modalImg = dialog.querySelector("img") as HTMLImageElement | null;
  expect(modalImg?.getAttribute("src")).toBe(cardImg!.getAttribute("src"));
  expect(within(dialog).queryByText("No dish photo")).toBeNull();
  await user.click(within(dialog).getByRole("button", { name: "Close dish details" }));
  await user.click(container.querySelector('[data-dish-id="D0002"]') as HTMLElement);
  expect(within(await screen.findByRole("dialog")).getByText("No dish photo")).toBeTruthy();
});

test("opening a menu directly does not load discovery; going back then does", async () => {
  const api = serve([ok(menu([dish("D1", "Idli")]))]);
  open("#/restaurants/R001");
  render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Spice Room" });
  expect(api.listUrls()).toHaveLength(0);

  await userEvent.setup().click(screen.getByRole("link", { name: /All restaurants/ }));
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
  expect(api.listUrls()).toHaveLength(1);
});

test("going back keeps the filters and the page, without asking the server again", async () => {
  const api = serve([ok(menu([dish("D1", "Idli")]))]);
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
  await user.selectOptions(screen.getByLabelText("City"), "Pune");
  await screen.findByRole("heading", { name: "Restaurants in Pune" });
  const requests = api.listUrls().length;

  const link = screen.getByRole("link", { name: "Spice Room, view menu" });
  await user.click(link);
  await screen.findByRole("heading", { level: 1, name: "Spice Room" });
  expect(screen.queryByRole("heading", { name: "Restaurants in Pune" })).toBeNull(); // hidden

  window.history.back();
  await waitFor(() => expect(screen.getByRole("heading", { name: "Restaurants in Pune" })).toBeTruthy());
  expect((screen.getByLabelText("City") as HTMLSelectElement).value).toBe("Pune");
  expect(api.listUrls()).toHaveLength(requests);
  expect(document.activeElement).toBe(screen.getByRole("link", { name: "Spice Room, view menu" }));
});

test("a menu page comes from nextOffset and the previous page is reachable", async () => {
  const api = serve([
    ok(menu([dish("D1", "First")], { total: 25, nextOffset: 24 })),
    ok(menu([dish("D25", "Last")], { total: 25, nextOffset: null })),
    ok(menu([dish("D1", "First")], { total: 25, nextOffset: 24 })),
  ]);
  open("#/restaurants/R001");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByText("First");
  expect((screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement).disabled).toBe(true);

  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByText("Last");
  expect(api.menuUrls()[1]!.searchParams.get("offset")).toBe("24");
  expect(screen.getByText("Showing 25–25 of 25 dishes")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);

  await user.click(screen.getByRole("button", { name: "Previous" }));
  await screen.findByText("First");
  expect(api.menuUrls()[2]!.searchParams.get("offset")).toBe("0");
});

test("the menu's Next and Previous scroll to the Menu heading once the new page has rendered", async () => {
  serve([
    ok(menu([dish("D1", "First")], { total: 25, nextOffset: 24 })),
    ok(menu([dish("D25", "Last")], { total: 25, nextOffset: null })),
    ok(menu([dish("D1", "First")], { total: 25, nextOffset: 24 })),
  ]);
  open("#/restaurants/R001");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByText("First");
  const scrolls = () => (window.scrollTo as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(([a]) => typeof a === "object").map(([a]) => a as ScrollToOptions);
  (window.scrollTo as unknown as ReturnType<typeof vi.fn>).mockClear();
  Object.defineProperty(window, "scrollY", { value: 500, configurable: true });
  const original = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.id === "dishes-title" ? ({ top: 300, height: 0 } as DOMRect) : original.call(this);
  });

  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByText("Last");
  await waitFor(() => expect(scrolls()).toHaveLength(1));
  expect(scrolls()[0]!.top).toBe(500 + 300 - 12);
});

test("an empty menu says so", async () => {
  serve([ok(menu([]))]);
  open("#/restaurants/R001");
  render(<App />);
  expect(await screen.findByRole("heading", { name: "This menu is empty" })).toBeTruthy();
  expect(screen.getByRole("heading", { level: 1, name: "Spice Room" })).toBeTruthy();
});

test("an unknown id (404) says so and offers the way back, with no retry", async () => {
  const api = serve([() => reply(404, { error: "NOT_FOUND" })]);
  open("#/restaurants/NOPE");
  render(<App />);
  expect((await screen.findByRole("alert")).textContent).toContain("We couldn’t find that restaurant");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.getByRole("link", { name: /All restaurants/ }).getAttribute("href")).toBe("#/");
  expect(api.menuUrls()[0]!.pathname).toBe("/api/public/restaurants/NOPE/menu");
});

test("an id too long to exist, or with odd characters, is refused or escaped before it is sent", async () => {
  const api = serve([() => reply(404, { error: "NOT_FOUND" })]);
  open(`#/restaurants/${"x".repeat(21)}`);
  const { unmount } = render(<App />);
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t find");
  expect(api.menuUrls()).toHaveLength(0);
  unmount();

  open(`#/restaurants/${encodeURIComponent("../a?b")}`);
  render(<App />);
  await screen.findByRole("alert");
  expect(api.menuUrls()[0]!.pathname).toBe("/api/public/restaurants/..%2Fa%3Fb/menu");
});

test("429, network failure, 500 and a malformed answer each show an error, and retry recovers", async () => {
  const good = menu([dish("D1", "Idli")]);
  const bad = menu([{ ...dish("D1", "Idli"), jainFriendly: undefined }]);
  for (const [first, text] of [
    [() => reply(429, { error: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 9 }), "about 9 seconds"],
    [() => Promise.reject(new TypeError("Failed")), "We couldn’t reach the server"],
    [() => reply(500, { error: "INTERNAL_ERROR" }), "Something went wrong on our side"],
    [() => reply(200, bad), "wasn’t in the form we expected"],
    [() => reply(200, { restaurant: "x" }), "wasn’t in the form we expected"],
  ] as const) {
    serve([first, ok(good)]);
    open("#/restaurants/R001");
    const { unmount } = render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain(text);
    expect(screen.queryByText("Idli")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Idli");
    unmount();
  }
});

test("the dish panel shows every detail, traps focus, closes on Escape and returns focus", async () => {
  serve([ok(menu([dish("D1", "Idli"), dish("D2", "Chicken", { vegType: "nonveg", jainFriendly: false, allergens: null, spiceLevel: 0 })]))]);
  open("#/restaurants/R001");
  render(<App />);
  const user = userEvent.setup();
  const card = (await screen.findByText("Idli")).closest("button")!;

  await user.click(card);
  const dialog = screen.getByRole("dialog", { name: "Idli" });
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  for (const text of ["Vegetarian", "Jain friendly", "Hot (3/5)", "20 min", "4.6", "Contains dairy, tree nut", "₹240", "No dish photo", "Spice Room"]) {
    expect(dialog.textContent).toContain(text);
  }
  const close = screen.getByRole("button", { name: "Close dish details" });
  expect(document.activeElement).toBe(close);
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole("link", { name: "Sign in to add this to your cart" }));
  await user.tab();
  expect(document.activeElement).toBe(close); // wrapped round: focus never leaves the dialog
  await user.tab({ shift: true });
  expect(dialog.contains(document.activeElement)).toBe(true);

  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(card);

  await user.click(screen.getByText("Chicken"));
  const second = screen.getByRole("dialog", { name: "Chicken" });
  for (const text of ["Non-vegetarian", "Not marked Jain friendly", "Not spicy (0/5)", "Allergens not known"]) {
    expect(second.textContent).toContain(text);
  }
  await user.click(screen.getByRole("button", { name: "Close dish details" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.body.style.overflow).toBe("");
});

test("menu text from the catalog is shown as plain text", async () => {
  serve([ok(menu([dish("D1", "<img src=x onerror=alert(1)>\u202E\u0007Bad")], { restaurant: info({ name: "<b>Evil</b>" }) }))]);
  open("#/restaurants/R001");
  const { container } = render(<App />);
  await screen.findByRole("heading", { level: 1, name: "<b>Evil</b>" });
  expect(container.querySelector("main b, main img")).toBeNull();
  expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("<img src=x onerror=alert(1)> Bad");
});

test("parseMenu rejects a page with any broken dish or restaurant", () => {
  expect(parseMenu(menu([dish("D1", "A")]), 0)!.dishes).toHaveLength(1);
  expect(parseMenu(menu([dish("D1", "A"), dish("D2", "B", { price: -1 })]), 0)).toBeNull();
  expect(parseMenu(menu([], { restaurant: info({ priceBand: 9 }) }), 0)).toBeNull();
  expect(parseMenu(menu([], { nextOffset: "24" }), 0)).toBeNull();
  expect(parseMenu(null, 0)).toBeNull();
});
