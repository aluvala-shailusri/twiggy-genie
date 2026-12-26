import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { App } from "../src/App";
import { parsePage, toSearchParams } from "../src/api/catalog";
import sources from "../src/assets/photos/sources.json";
import packCreditsJson from "../src/assets/food/credits.json";
import { allergenText } from "../src/components/Badges";
import { FoodImage } from "../src/components/FoodImage";
import { CITIES, CUISINES, CUISINE_PHOTO } from "../src/food/cuisines";
import { PHOTOS } from "../src/food/photos";

const packCredits = packCreditsJson as { key: string; status: string }[];
const dish = (id: string, name: string, rating: number, extra: object = {}) => ({
  id, name, price: 240, vegType: "veg", jainFriendly: false, spiceLevel: 2, allergens: [], prepMinutes: 20, rating, ...extra,
});
const restaurant = (id: string, name: string, cuisine: string, extra: object = {}) => ({
  id, name, city: "Bengaluru", cuisine, rating: 4.4, isOpen: true, openHours: "10:00-23:00", priceBand: 2,
  matchingDishCount: 2, dishes: [dish(`${id}-d1`, `${name} special`, 4.9), dish(`${id}-d2`, "Plain rice", 3.9)], ...extra,
});
const page = (restaurants: object[], extra: object = {}) => ({
  city: "Bengaluru", total: restaurants.length, nextOffset: null, restaurants, ...extra,
});
const reply = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

const FIRST = page([restaurant("R001", "Spice Room", "South Indian"), restaurant("R002", "Dum House", "Biryani", { isOpen: false })], {
  total: 15,
  nextOffset: 12,
});

/** Answers each request with the next reply; the last one repeats. Returns the requested URLs. */
function serve(...replies: Array<() => Promise<Response>>) {
  let n = 0;
  // A visitor with no session: the sign-in check is answered here and kept out of the catalog calls.
  const fetch = vi.fn((url: string) =>
    url.startsWith("/api/auth/") ? reply(401, { error: "UNAUTHENTICATED" }) : replies[Math.min(n++, replies.length - 1)]!(),
  );
  vi.stubGlobal("fetch", fetch);
  return () => fetch.mock.calls.map(([url]) => new URL(String(url), "http://x")).filter((u) => !u.pathname.startsWith("/api/auth/"));
}
const ok = (body: unknown) => () => reply(200, body);
const lastQuery = (urls: URL[]) => Object.fromEntries(urls.at(-1)!.searchParams);
const cards = (container: HTMLElement, kind: string) => container.querySelectorAll(`article.${kind}-card`);

test("opens straight into discovery and loads the first page from the public API", async () => {
  const urls = serve(ok(FIRST));
  render(<App />);

  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  expect(screen.getByText("Loading restaurants")).toBeTruthy();
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
  expect(urls()).toHaveLength(1);
  expect(urls()[0]!.pathname).toBe("/api/public/restaurants");
  expect(Object.fromEntries(urls()[0]!.searchParams)).toEqual({ city: "Bengaluru", limit: "12", offset: "0" });
  expect(screen.getByText("Showing 1–2 of 15")).toBeTruthy();
});

test("shows catalog values as given: names, ratings, cuisine, open state, price band", async () => {
  serve(ok(FIRST));
  const { container } = render(<App />);
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });

  const [open, closed] = cards(container, "restaurant") as unknown as HTMLElement[];
  expect(within(open!).getByRole("heading", { name: "Spice Room, view menu" })).toBeTruthy();
  expect(open!.textContent).toContain("Open for orders");
  expect(open!.textContent).toContain("4.4");
  expect(open!.textContent).toContain("South Indian");
  expect(open!.textContent).toContain("₹₹");
  expect(open!.getAttribute("data-restaurant-id")).toBe("R001");
  expect(closed!.textContent).toContain("Closed");
  expect(screen.queryByText(/sample/i)).toBeNull();
});

test("top-rated dishes and the featured dish come from the returned catalog rows", async () => {
  serve(ok(FIRST));
  const { container } = render(<App />);
  await screen.findByRole("heading", { name: "Top-rated dishes" });

  const names = within(screen.getByRole("region", { name: "Top-rated dishes" }))
    .getAllByRole("heading", { level: 3 })
    .map((h) => h.textContent);
  expect(names.slice(0, 2).sort()).toEqual(["Dum House special", "Spice Room special"]);
  expect(names.at(-1)).toBe("Plain rice");
  expect(container.querySelector('[data-dish-id="R001-d1"]')!.textContent).toContain("₹240");
});

test("restaurant cards show a menu photo of a dish on their own menu, labelled as such, and fall back to a placeholder", async () => {
  serve(ok(page([restaurant("R001", "Chaat Hub 1", "South Indian"), restaurant("R002", "Dosa Express 2", "South Indian")])));
  const { container } = render(<App />);
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });

  for (const card of cards(container, "restaurant") as unknown as HTMLElement[]) {
    const note = card.querySelector(".photo-note")!;
    expect(note.textContent).toMatch(/ · menu photo$/);
    expect(note.getAttribute("title")).toMatch(/Not a photo of the restaurant/);
    const img = card.querySelector("img")!;
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("alt")).toBe("");
    expect(img.getAttribute("srcset")).toMatch(/400w, .* 800w/);
  }

  // A restaurant this app has no picture mapping for gets the plain placeholder, never a guess from its cuisine.
  cleanup();
  serve(ok(page([restaurant("R9", "Mystery Kitchen", "Martian")])));
  const second = render(<App />);
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
  const [unknown] = cards(second.container, "restaurant") as unknown as HTMLElement[];
  expect(unknown!.querySelector("img")).toBeNull();
  expect(unknown!.querySelector(".photo-note")).toBeNull();
  expect(unknown!.querySelector(".is-missing")!.textContent).toContain("MK");
});

test("a restaurant cover that fails to load becomes the placeholder", async () => {
  serve(ok(page([restaurant("R001", "Chaat Hub 1", "South Indian")])));
  const { container } = render(<App />);
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
  const card = cards(container, "restaurant")[0] as HTMLElement;
  fireEvent.error(card.querySelector("img")!);
  expect(card.querySelector("img")).toBeNull();
  expect(card.querySelector(".is-missing")).not.toBeNull();
});

test("every cuisine in the category strip has a picture that exists", () => {
  for (const cuisine of CUISINES) expect(PHOTOS[CUISINE_PHOTO[cuisine]!], cuisine).toBeDefined();
});

test("every filter is sent to the server and resets to the first page", async () => {
  const urls = serve(ok(FIRST));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });

  await user.click(screen.getByRole("button", { name: "Next" }));
  await waitFor(() => expect(lastQuery(urls()).offset).toBe("12"));
  await user.selectOptions(screen.getByLabelText("City"), "Pune");
  await waitFor(() => expect(lastQuery(urls())).toMatchObject({ city: "Pune", offset: "0" }));
  await user.selectOptions(screen.getByLabelText("Diet"), "jain");
  await user.selectOptions(screen.getByLabelText("Dish price"), "250");
  await user.selectOptions(screen.getByLabelText("Rating"), "4.5");
  await user.click(screen.getByRole("button", { name: "Biryani" }));
  await waitFor(() =>
    expect(lastQuery(urls())).toEqual({
      city: "Pune", limit: "12", offset: "0", diet: "jain", maxDishPrice: "250", minRating: "4.5", cuisine: "Biryani",
    }),
  );
  expect(screen.getByRole("button", { name: "Biryani" }).getAttribute("aria-pressed")).toBe("true");
});

test("search waits for a pause in typing, then asks the server", async () => {
  const urls = serve(ok(FIRST));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
  const before = urls().length;

  await user.type(screen.getByRole("searchbox"), "dum");
  expect(urls()).toHaveLength(before);
  await waitFor(() => expect(lastQuery(urls()).q).toBe("dum"));
  expect(urls().length).toBe(before + 1);
});

test("pages come from nextOffset and the previous page is reachable", async () => {
  const urls = serve(ok(FIRST), ok(page([restaurant("R9", "Late Page", "Chinese")], { total: 13, nextOffset: null })));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
  expect((screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement).disabled).toBe(true);

  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("heading", { name: "Late Page, view menu" });
  expect(lastQuery(urls()).offset).toBe("12");
  expect(screen.getByText("Showing 13–13 of 13")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole("group", { name: "Choose a featured dish" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Previous" }));
  await waitFor(() => expect(lastQuery(urls()).offset).toBe("0"));
});

test("an empty answer says so and clearing filters asks again", async () => {
  const urls = serve(ok(page([], { total: 0 })), ok(FIRST));
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Nothing matches" });

  await user.click(screen.getAllByRole("button", { name: "Clear filters" }).at(-1)!);
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
  expect(urls()).toHaveLength(2);
});

test("400 and 422 answers explain the problem and offer to clear the filters", async () => {
  serve(() => reply(400, { error: "INVALID_INPUT", details: [{ field: "minRating", message: "Must be a number" }] }), ok(FIRST));
  render(<App />);
  expect((await screen.findByRole("alert")).textContent).toContain("That search can’t be used");
  await userEvent.setup().click(screen.getByRole("button", { name: "Clear filters" }));
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
});

test("an unknown city (422) lists the cities we serve", async () => {
  serve(() => reply(422, { error: "UNKNOWN_CITY", validCities: [...CITIES] }));
  render(<App />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("We don’t serve that city");
  for (const city of CITIES) expect(alert.textContent).toContain(city);
});

test("a rate limit (429) shows the wait, and trying again recovers", async () => {
  serve(() => reply(429, { error: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 17 }), ok(FIRST));
  render(<App />);
  expect((await screen.findByRole("alert")).textContent).toContain("about 17 seconds");
  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
});

test("a network failure, a server error and a malformed answer each show an error, never data", async () => {
  for (const [first, title] of [
    [() => Promise.reject(new TypeError("Failed to fetch")), "We couldn’t reach the server"],
    [() => reply(500, { error: "INTERNAL_ERROR" }), "Something went wrong on our side"],
    [() => reply(200, { restaurants: "nope" }), "The answer wasn’t in the form we expected"],
  ] as const) {
    serve(first, ok(FIRST));
    const { unmount } = render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain(title);
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
    unmount();
  }
});

test("catalog text is shown as plain text and cleaned of control characters", async () => {
  const hostile = restaurant("R1", "<img src=x onerror=alert(1)>\u202E\u0007Evil", "South Indian");
  serve(ok(page([hostile])));
  const { container } = render(<App />);
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });

  expect(container.querySelector("article img[src='x']")).toBeNull();
  const heading = within(container.querySelector("article.restaurant-card")!).getByRole("heading");
  expect(heading.textContent).toBe("<img src=x onerror=alert(1)> Evil");
});

test("parsePage rejects rows that break the contract", () => {
  const good = page([restaurant("R1", "A", "Biryani")]);
  expect(parsePage(good, 0)!.listings).toHaveLength(1);
  expect(parsePage({ ...good, restaurants: [restaurant("R1", "A", "Biryani", { rating: 9 })] }, 0)).toBeNull();
  expect(parsePage({ ...good, restaurants: [restaurant("R1", "A", "Biryani", { priceBand: 0 })] }, 0)).toBeNull();
  expect(parsePage({ ...good, nextOffset: "12" }, 0)).toBeNull();
  const noName = restaurant("R1", "A", "Biryani", { dishes: [dish("d", "", 4), dish("e", "Fine", 4)] });
  expect(parsePage(page([noName]), 0)!.listings[0]!.dishes.map((d) => d.name)).toEqual(["Fine"]);
  expect(toSearchParams({ city: "Pune", q: "  ", cuisine: null, diet: null, maxDishPrice: null, minRating: null, offset: 0 }).has("q")).toBe(false);
});

test("the city and cuisine lists match the dataset", () => {
  const file = join(import.meta.dirname, "../../twiggy_genie_v1/restaurants.csv");
  if (!existsSync(file)) return;
  const rows = readFileSync(file, "utf8").trim().split(/\r?\n/).slice(1).map((line) => line.split(","));
  const header = readFileSync(file, "utf8").split(/\r?\n/)[0]!.split(",");
  const column = (name: string) => [...new Set(rows.map((row) => row[header.indexOf(name)]))].sort();
  expect([...CITIES].sort()).toEqual(column("city"));
  expect([...CUISINES].sort()).toEqual(column("cuisine"));
});

test("Ask Genie is a real destination, in the header and on the phone's tab bar", () => {
  serve(ok(FIRST));
  render(<App />);
  const main = screen.getByRole("navigation", { name: "Main" });
  expect(within(main).getByRole("link", { name: "Ask Genie" }).getAttribute("href")).toBe("#/genie");
  expect(within(screen.getByRole("navigation", { name: "Sections" })).getByRole("link", { name: "Genie" }).getAttribute("href")).toBe("#/genie");
});

test("a photo that fails, or is not known, shows a placeholder", () => {
  const { container, rerender } = render(<FoodImage photo="licensed:dosa" sizes="100px" />);
  fireEvent.error(screen.getByRole("img"));
  expect(screen.queryByRole("img")).toBeNull();
  expect(container.querySelector(".is-missing")).not.toBeNull();

  rerender(<FoodImage photo="licensed:veg-hakka-noodles" sizes="100px" />);
  expect(screen.getByRole("img").getAttribute("alt")).toBe("Veg Hakka Noodles");
  rerender(<FoodImage photo="not-a-picture" label="Spice Room" sizes="100px" />);
  expect(container.querySelector(".is-missing")).not.toBeNull();
  rerender(<FoodImage sizes="100px" label="Spice Room" caption="South Indian" />);
  expect(container.textContent).toBe("SRSouth Indian");
});

test("unknown allergens are never shown as none", () => {
  expect(allergenText(null)).toBe("Allergens not known");
  expect(allergenText([])).toBe("No allergens listed");
  expect(allergenText(["tree_nut", "soy"])).toBe("Contains tree nut, soy");
});

test("every picture that can be shown has a recorded author, licence and source, and nothing unlicensed is shipped", () => {
  const licensed = Object.keys(PHOTOS).filter((key) => key.startsWith("licensed:")).map((key) => key.slice(9));
  expect(licensed.sort()).toEqual(sources.photos.map((photo) => photo.slug).sort());
  // Pictures from the supplied pack appear only with a credit that says what is known of their licence.
  const packKeys = Object.keys(PHOTOS).filter((key) => !key.startsWith("licensed:"));
  expect(packKeys.sort()).toEqual(packCredits.map((credit) => credit.key).sort());
  for (const credit of packCredits) expect(credit.status).toBe("free-licence");
  for (const photo of sources.photos) {
    const pexels = photo.license === "Pexels License";
    expect(photo.license).toMatch(/^(CC0|CC BY(-SA)? [234]\.0|Pexels License)$/);
    expect(photo.licenseUrl).toContain(pexels ? "pexels.com/license" : "creativecommons.org");
    expect(photo.source).toMatch(pexels ? /^https:\/\/www\.pexels\.com\/photo\// : /^https:\/\/commons\.wikimedia\.org\/wiki\/File:/);
    expect(photo.author).not.toBe("");
    for (const { file } of Object.values(photo.files)) {
      expect(existsSync(join(import.meta.dirname, "../src/assets/photos", file))).toBe(true);
    }
  }
});
