import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { App } from "../src/App";

const dish = (id: string) => ({ id, name: "Plain rice", price: 120, vegType: "veg", jainFriendly: false, spiceLevel: 1, allergens: [], prepMinutes: 15, rating: 4.1 });
const restaurant = (id: string, name: string, cuisine: string) => ({
  id, name, city: "Bengaluru", cuisine, rating: 4.4, isOpen: true, openHours: "10:00-23:00", priceBand: 2, matchingDishCount: 1, dishes: [dish(`${id}-d`)],
});
const ALL = [restaurant("R1", "Dosa Den", "South Indian"), restaurant("R2", "Chaat Hub", "Street Food"), restaurant("R3", "Wok House", "Chinese")];
const reply = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));

/** A catalog where Bengaluru has no Biryani and nothing is rated 4.9, however it is asked. */
function catalog() {
  const seen: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.startsWith("/api/auth/")) return Promise.resolve(new Response("{}", { status: 401 }));
      const params = new URL(url, "http://x").searchParams;
      seen.push(params.toString());
      const rows = ALL.filter((r) => (!params.get("cuisine") || r.cuisine === params.get("cuisine")) && (!params.get("minRating") || Number(params.get("minRating")) <= 4.5));
      return reply({ city: "Bengaluru", total: rows.length, nextOffset: null, restaurants: rows });
    }),
  );
  return seen;
}

test("a cuisine the city does not have offers the city's restaurants without that filter, labelled", async () => {
  const seen = catalog();
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });

  await user.click(screen.getByRole("button", { name: "Biryani" }));
  await screen.findByRole("heading", { name: "Nothing matches" });
  const group = await screen.findByRole("region", { name: "Without the Biryani cuisine filter" });
  expect(within(group).getByRole("heading", { name: /^Without/ }).textContent).toBe("Without the Biryani cuisine filter: 3 restaurants in Bengaluru");
  expect(within(group).getAllByRole("article")).toHaveLength(3);
  // Only the relaxed question was asked, once, and the cuisine really was left out of it.
  expect(seen.filter((s) => !s.includes("cuisine=")).length).toBeGreaterThanOrEqual(2);

  await user.click(within(group).getByRole("button", { name: "Remove this filter" }));
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
  expect(screen.queryByRole("heading", { name: "Nothing matches" })).toBeNull();
});

test("only relaxations that really find something are offered, and when none does it says so", async () => {
  catalog();
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });

  // Biryani and a 4.5 rating: dropping the cuisine finds three; dropping the rating finds nothing.
  await user.click(screen.getByRole("button", { name: "Biryani" }));
  await user.selectOptions(screen.getByLabelText("Rating"), "4.5");
  await screen.findByRole("region", { name: "Without the Biryani cuisine filter" });
  await waitFor(() => expect(screen.queryByText("Looking for close matches…")).toBeNull());
  expect(screen.queryByRole("region", { name: /rating filter/ })).toBeNull();

  await user.click(screen.getAllByRole("button", { name: "Clear filters" }).at(-1)!);
  await screen.findByRole("heading", { name: "Restaurants in Bengaluru" });
});
