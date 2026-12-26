import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { App } from "../src/App";
import { changeCart, parseCart, signature } from "../src/api/cart";
import { deferred, json, shop } from "./shop";

const open = (hash: string) => (window.location.hash = hash);
const countIn = async (n: number) => screen.findByRole("link", { name: new RegExp(`^Cart, ${n} ${n === 1 ? "item" : "items"}$`) });

test("the header cart shows the server's count, and a signed-out visitor is sent to sign in first", async () => {
  const anon = shop({ session: false });
  open("#/cart");
  const { unmount } = render(<App />);
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(anon.of("GET", "/cart")).toHaveLength(0);
  unmount();

  const server = shop();
  server.fill({ D1: 2, D2: 1 });
  open("#/");
  render(<App />);
  await countIn(3);
});

test("the cart shows the server's lines, prices and total, and does not add anything up itself", async () => {
  const server = shop();
  server.fill({ D1: 2, D2: 1 });
  server.state.totalOverride = 355; // the server's figure: 350 of dishes, and 5 the page knows nothing about
  open("#/cart");
  render(<App />);
  const items = within(await screen.findByRole("region", { name: "Items" }));

  expect(items.getByRole("heading", { name: "Idli" })).toBeTruthy();
  expect(items.getByText("₹100 each")).toBeTruthy();
  expect(items.getByText("₹200")).toBeTruthy();
  expect(items.getByText("₹150")).toBeTruthy();
  const summary = within(screen.getByRole("complementary", { name: "Summary" }));
  expect(summary.getByText("₹355")).toBeTruthy();
  expect(summary.getByText(/Estimated delivery about 40 min/)).toBeTruthy();
  expect(summary.getByText(/Budget in force: ₹500/)).toBeTruthy();
  expect(summary.getByRole("link", { name: "Review and checkout" }).getAttribute("href")).toBe("#/checkout");
});

test("an empty cart, and a cart that can't be loaded, each say so; retry recovers", async () => {
  const server = shop();
  server.next("GET /cart", () => json(500, { error: "INTERNAL_ERROR" }));
  open("#/cart");
  render(<App />);
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t load your cart");
  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("heading", { name: "Your cart is empty" });
});

test("nothing shows as changed until the server answers", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  open("#/cart");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Idli" });

  const wait = deferred();
  server.next("POST /cart/items", wait.answer);
  await user.click(screen.getByRole("button", { name: "Increase quantity of Idli" }));
  const line = screen.getByRole("heading", { name: "Idli" }).closest("li")!;
  expect(line.getAttribute("aria-busy")).toBe("true");
  expect((screen.getByRole("button", { name: "Increase quantity of Idli" }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(line).getByText("₹100", { selector: ".line-total" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Cart, 1 item" })).toBeTruthy();

  server.state.cart.lines.D1 = 2;
  wait.release(await server.cartResponse());
  await within(line).findByText("₹200", { selector: ".line-total" });
  expect(line.getAttribute("aria-busy")).toBe("false");
  expect(server.of("POST", "/cart/items")[0]!.body).toEqual({ dishId: "D1", quantity: 1 });
  await countIn(2);
});

test("reducing sets the quantity; one is the floor, and removing is a separate, reviewed step", async () => {
  const server = shop();
  server.fill({ D1: 2 });
  open("#/cart");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Idli" });

  await user.click(screen.getByRole("button", { name: "Decrease quantity of Idli" }));
  await countIn(1);
  expect(server.of("POST", "/cart/items")[0]!.body).toEqual({ dishId: "D1", setQuantity: 1 });
  expect((screen.getByRole("button", { name: "Decrease quantity of Idli" }) as HTMLButtonElement).disabled).toBe(true);
});

test("removing an item asks first, names what goes, and Cancel changes nothing", async () => {
  const server = shop();
  server.fill({ D1: 2, D2: 1 });
  open("#/cart");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Idli" });

  const remove = screen.getByRole("button", { name: "Remove Idli from cart" });
  await user.click(remove);
  const dialog = screen.getByRole("alertdialog", { name: "Remove this item?" });
  expect(dialog.textContent).toContain("2 × Idli (₹200)");
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(document.activeElement).toBe(remove);
  expect(server.of("DELETE", "/cart/items/D1")).toHaveLength(0);

  await user.click(remove);
  await user.click(screen.getByRole("button", { name: "Remove item" }));
  await waitFor(() => expect(screen.queryByRole("heading", { name: "Idli" })).toBeNull());
  expect(server.of("DELETE", "/cart/items/D1")).toHaveLength(1);
  expect(screen.getByText("Idli was removed from your cart.", { selector: ".visually-hidden" })).toBeTruthy();
  await countIn(1);
});

test("clearing lists everything and the limits it ends; a cart that changed meanwhile must be reviewed again", async () => {
  const server = shop();
  server.fill({ D1: 1, D2: 1 });
  server.state.cart.temp.allergens = ["peanut"];
  open("#/cart");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Idli" });

  await user.click(screen.getByRole("button", { name: "Clear cart" }));
  const dialog = screen.getByRole("alertdialog", { name: "Clear your whole cart?" });
  expect(dialog.textContent).toContain("1 × Idli");
  expect(dialog.textContent).toContain("1 × Dosa");
  expect(dialog.textContent).toContain("Clearing the cart ends them");
  expect(dialog.textContent).toContain("avoid peanut");

  server.state.cart.lines.D2 = 3; // changed on another device
  await user.click(within(dialog).getByRole("button", { name: "Clear cart" }));
  await screen.findByText(/Your cart changed since you opened this/);
  expect(server.of("DELETE", "/cart")).toHaveLength(0);
  expect(screen.getByRole("alertdialog").textContent).toContain("3 × Dosa");

  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Clear cart" }));
  await screen.findByRole("heading", { name: "Your cart is empty" });
  expect(server.of("DELETE", "/cart")).toHaveLength(1);
  expect(screen.queryByRole("link", { name: /^Cart, / })).toBeNull();
});

test("a price the server now reports differently is pointed out, not slipped in", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  open("#/cart");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Idli" });

  server.state.prices.D1 = 120;
  await user.click(screen.getByRole("button", { name: "Increase quantity of Idli" }));
  const notice = await screen.findByText(/Prices changed/);
  expect(notice.closest("div")!.textContent).toContain("Idli: ₹100 → ₹120");
  expect(screen.getByText("₹240", { selector: ".line-total" })).toBeTruthy();
});

test("a refusal shows the server's reason, leaves the cart as it was, and reloads the cart", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  server.state.blocked.D1 = "BUDGET_EXCEEDED";
  open("#/cart");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Idli" });
  const reads = server.of("GET", "/cart").length;

  await user.click(screen.getByRole("button", { name: "Increase quantity of Idli" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Idli: This would take the cart over your budget.");
  expect(screen.getByText("₹100", { selector: ".line-total" })).toBeTruthy();
  await waitFor(() => expect(server.of("GET", "/cart").length).toBe(reads + 1));
});

test("server warnings about the cart are listed, with a way to fix them where there is one", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  server.state.warnings = [{ code: "RESTAURANT_CLOSED" }, { code: "CITY_REQUIRED" }, { code: "ALLERGEN_BLOCKED", dishId: "D1" }];
  open("#/cart");
  render(<App />);
  const box = (await screen.findByText(/Before you could order/)).closest("div")!;
  expect(box.textContent).toContain("closed right now");
  expect(box.textContent).toContain("Set your city in your profile first");
  expect(box.textContent).toContain("(Idli)");
  expect(within(box).getByRole("link", { name: "Open profile" }).getAttribute("href")).toBe("#/profile");
});

test("when the session ends mid-change, the user is signed out everywhere and the cart is forgotten", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  open("#/cart");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Idli" });

  server.state.session = false;
  await user.click(screen.getByRole("button", { name: "Increase quantity of Idli" }));
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(screen.queryByRole("link", { name: /^Cart, / })).toBeNull();
  expect(screen.queryByText("Idli")).toBeNull();
  expect(screen.getAllByRole("alert").some((a) => a.textContent?.includes("session has expired"))).toBe(true);
});

test("signing out forgets the cart", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  open("#/profile");
  render(<App />);
  await countIn(1);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Sign out" }));
  await screen.findByRole("link", { name: "Sign in" });
  expect(screen.queryByRole("link", { name: /^Cart, / })).toBeNull();
  expect(server.state.session).toBe(false);
});

async function openDish(name: string) {
  const user = userEvent.setup();
  await user.click((await screen.findByText(name)).closest("button")!);
  return { user, dialog: await screen.findByRole("dialog", { name }) };
}

test("a dish is added from the menu only once the server confirms, and the count follows", async () => {
  const server = shop();
  open("#/restaurants/R1");
  render(<App />);
  const { user, dialog } = await openDish("Idli");

  const wait = deferred();
  server.next("POST /cart/items", wait.answer);
  await user.click(within(dialog).getByRole("button", { name: "Add to cart" }));
  expect(within(dialog).getByRole("button", { name: "Adding…" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: /^Cart, / })).toBeNull();

  server.fill({ D1: 1 });
  wait.release(await server.cartResponse());
  await within(dialog).findByText("Added to your cart.");
  await countIn(1);
  expect(server.of("POST", "/cart/items")[0]!.body).toEqual({ dishId: "D1", quantity: 1 });
  expect(within(dialog).getByText("In your cart: 1")).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Add one more" })).toBeTruthy();
});

test("a signed-out visitor is offered sign-in from the dish and returns to the menu", async () => {
  shop({ session: false });
  open("#/restaurants/R1");
  render(<App />);
  const { user, dialog } = await openDish("Idli");
  await user.click(within(dialog).getByRole("link", { name: "Sign in to add this to your cart" }));
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a dish the server refuses is not added, and the reason is the server's", async () => {
  const server = shop();
  server.state.blocked.D1 = "ALLERGEN_BLOCKED";
  open("#/restaurants/R1");
  render(<App />);
  const { user, dialog } = await openDish("Idli");
  await user.click(within(dialog).getByRole("button", { name: "Add to cart" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("allergen");
  expect(screen.queryByRole("link", { name: /^Cart, / })).toBeNull();

  server.state.blocked.D1 = "CITY_REQUIRED";
  await user.click(within(dialog).getByRole("button", { name: "Add to cart" }));
  await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("Set your city"));
  expect(within(dialog).getByRole("link", { name: "Open profile" })).toBeTruthy();
});

test("adding from another restaurant needs an explicit replace, and says what is lost", async () => {
  const server = shop();
  server.fill({ D1: 2 });
  open("#/restaurants/R2");
  render(<App />);
  await countIn(2);
  const { user, dialog } = await openDish("Biryani");
  await user.click(within(dialog).getByRole("button", { name: "Add to cart" }));

  const confirm = await screen.findByRole("alertdialog", { name: "Replace your cart?" });
  expect(confirm.textContent).toContain("Spice Room");
  expect(confirm.textContent).toContain("2 × Idli");
  expect(server.state.cart.lines).toEqual({ D1: 2 });
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getByRole("dialog", { name: "Biryani" })).toBeTruthy(); // only the inner one closed
  expect(server.of("POST", "/cart/items").every((c) => !c.body.replaceCart)).toBe(true);

  await user.click(within(dialog).getByRole("button", { name: "Add to cart" }));
  await user.click(await screen.findByRole("button", { name: "Replace cart" }));
  await within(dialog).findByText("Your cart now holds only this dish.");
  expect(server.of("POST", "/cart/items").at(-1)!.body).toEqual({ dishId: "D3", quantity: 1, replaceCart: true });
  expect(server.state.cart.lines).toEqual({ D3: 1 });
});

test("a replace review that has gone stale is shown again before anything is replaced", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  open("#/restaurants/R2");
  render(<App />);
  const { user, dialog } = await openDish("Biryani");
  await user.click(within(dialog).getByRole("button", { name: "Add to cart" }));
  await screen.findByRole("alertdialog", { name: "Replace your cart?" });

  server.state.cart.lines.D2 = 4;
  await user.click(screen.getByRole("button", { name: "Replace cart" }));
  await screen.findByText(/Your cart changed since you opened this/);
  expect(screen.getByRole("alertdialog").textContent).toContain("4 × Dosa");
  expect(server.of("POST", "/cart/items").every((c) => !c.body.replaceCart)).toBe(true);
});

test("the cart reader refuses answers that break the contract", () => {
  const good = { restaurant: null, items: [], total: 0, etaMinutes: null, budget: null, effectiveRestrictions: { diet: null, allergens: [], maxTotal: null }, restrictions: { diets: [], allergens: [], maxTotal: null }, warnings: [] };
  expect(parseCart({ cart: good }).items).toEqual([]);
  expect(() => parseCart({ cart: { ...good, total: "9" } })).toThrow();
  expect(() => parseCart({ cart: { ...good, items: [{ dishId: "D1", name: "A", quantity: 0, unitPrice: 1, lineTotal: 0 }], restaurant: { id: "R", name: "R", isOpen: true } } })).toThrow();
  expect(() => parseCart({ cart: { ...good, items: [{ dishId: "D1", name: "A", quantity: 1, unitPrice: 1, lineTotal: 1 }] } })).toThrow(); // items without a restaurant
  expect(() => parseCart({})).toThrow();
  const a = parseCart({ cart: good });
  expect(signature(a)).toBe(signature(parseCart({ cart: good })));
});

test("cart calls carry only what the API accepts", async () => {
  const server = shop();
  server.fill({ D1: 1 });
  await changeCart("D1", { quantity: 1 });
  await changeCart("D1", { setQuantity: 3 });
  await changeCart("D3", { quantity: 1 }, true);
  expect(server.calls.map((c) => c.body)).toEqual([{ dishId: "D1", quantity: 1 }, { dishId: "D1", setQuantity: 3 }, { dishId: "D3", quantity: 1, replaceCart: true }]);
});
