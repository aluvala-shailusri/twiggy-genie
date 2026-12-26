import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { App } from "../src/App";
import { canonicalCity, parseProfile } from "../src/api/account";
import { CITIES } from "../src/food/cuisines";
import { validate } from "../src/auth/AuthPages";

const json = (status: number, body: unknown) =>
  Promise.resolve(new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

interface Profile {
  fullName: string | null; address: string | null; city: string | null; diet: string | null; allergens: string[]; defaultBudget: number | null;
}
const blank = (): Profile => ({ fullName: null, address: null, city: null, diet: null, allergens: [], defaultBudget: null });

/**
 * A small stand-in for the API. `session` plays the part of the HttpOnly cookie, which the page
 * never sees: the app can only ask `/auth/me`.
 */
function api(start: { session?: boolean; profile?: Partial<Profile> } = {}) {
  const state = { session: start.session ?? false, profile: { ...blank(), ...start.profile }, email: "asha@example.com" };
  const calls: Array<{ method: string; path: string; body: any; credentials?: RequestCredentials }> = [];
  const override: Record<string, (() => Promise<Response>) | undefined> = {};
  const fetch = vi.fn((url: string, init: RequestInit = {}) => {
    const path = url.replace(/^\/api/, "").split("?")[0]!;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body, credentials: init.credentials });
    const key = `${method} ${path}`;
    if (override[key]) return override[key]!();
    switch (key) {
      case "GET /auth/me":
        return state.session ? json(200, { user: { email: state.email, createdAt: "2026-01-05T10:00:00Z" } }) : json(401, { error: "UNAUTHENTICATED" });
      case "POST /auth/signup":
        state.session = true;
        state.email = body.email;
        return json(201, { user: { email: body.email } });
      case "POST /auth/login":
        if (body.password !== "correct-horse") return json(401, { error: "INVALID_CREDENTIALS" });
        state.session = true;
        state.email = body.email;
        return json(200, { user: { email: body.email } });
      case "POST /auth/logout":
        state.session = false;
        return json(204, null);
      case "GET /profile":
        return state.session ? json(200, { profile: state.profile }) : json(401, { error: "UNAUTHENTICATED" });
      case "PATCH /profile":
        if (!state.session) return json(401, { error: "UNAUTHENTICATED" });
        state.profile = { ...state.profile, ...body };
        return json(200, { profile: state.profile });
      default:
        return json(200, { city: "Bengaluru", total: 0, nextOffset: null, restaurants: [] });
    }
  });
  vi.stubGlobal("fetch", fetch);
  return { state, calls, override, of: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path) };
}

const open = (hash: string) => (window.location.hash = hash);
const signedInAs = () => screen.queryByRole("link", { name: "Profile" });

test("with no session, the visitor is anonymous, and a reload with one restores it without any stored token", async () => {
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  const first = api();
  const { unmount } = render(<App />);
  await screen.findByRole("link", { name: "Sign in" });
  expect(signedInAs()).toBeNull();
  expect(first.of("GET", "/auth/me")[0]!.credentials).toBe("same-origin");
  unmount();

  const second = api({ session: true });
  render(<App />);
  await screen.findByRole("link", { name: "Profile" });
  expect(second.of("GET", "/auth/me")).toHaveLength(1);
  expect(setItem).not.toHaveBeenCalled();
  expect(document.cookie).toBe("");
  expect(JSON.stringify(localStorage) + JSON.stringify(sessionStorage)).toBe("{}{}");
});

test("sign-up checks the form first, sends it, then lands on the profile to set preferences", async () => {
  const server = api();
  open("#/signup");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Create your account" });

  await user.click(screen.getByRole("button", { name: "Create account" }));
  expect(screen.getByText("Enter your email address.")).toBeTruthy();
  expect(screen.getByText("Enter your password.")).toBeTruthy();
  await user.type(screen.getByLabelText("Email"), "not-an-email");
  await user.type(screen.getByLabelText("Password"), "short");
  await user.click(screen.getByRole("button", { name: "Create account" }));
  expect(screen.getByText(/valid email address/)).toBeTruthy();
  expect(screen.getByText("Use at least 8 characters.")).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByLabelText("Email"));
  expect(screen.getByLabelText("Email").getAttribute("aria-invalid")).toBe("true");
  expect(server.of("POST", "/auth/signup")).toHaveLength(0);

  await user.clear(screen.getByLabelText("Email"));
  await user.type(screen.getByLabelText("Email"), "  Asha@Example.com ");
  await user.clear(screen.getByLabelText("Password"));
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Create account" }));

  await screen.findByRole("heading", { level: 1, name: "Profile" });
  expect(server.of("POST", "/auth/signup")[0]!.body).toEqual({ email: "asha@example.com", password: "correct-horse" });
  expect(window.location.hash).toBe("#/profile");
  expect(screen.getByText("Not set yet. Choose one so menus can respect it.")).toBeTruthy();
});

test("an email that is already registered is explained", async () => {
  const server = api();
  server.override["POST /auth/signup"] = () => json(409, { error: "EMAIL_TAKEN" });
  open("#/signup");
  render(<App />);
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Email"), "asha@example.com");
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Create account" }));
  expect((await screen.findByRole("alert")).textContent).toContain("already exists");
});

test("wrong credentials show one message and clear the password; the right ones sign in and return home", async () => {
  api();
  open("#/signin");
  render(<App />);
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Email"), "asha@example.com");
  await user.type(screen.getByLabelText("Password"), "wrong");
  await user.click(screen.getByRole("button", { name: "Sign in" }));

  expect((await screen.findByRole("alert")).textContent).toBe("The email or password is incorrect.");
  expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("");
  expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy(); // header still anonymous

  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("link", { name: "Profile" });
  await waitFor(() => expect(window.location.hash).toBe("#/"));
  expect(screen.queryByRole("heading", { name: "Welcome back" })).toBeNull();
});

test("the password can be shown and hidden, and sign-in explains rate limits and network failures", async () => {
  const server = api();
  open("#/signin");
  render(<App />);
  const user = userEvent.setup();
  const password = (await screen.findByLabelText("Password")) as HTMLInputElement;
  expect(password.type).toBe("password");
  expect(password.autocomplete).toBe("current-password");
  await user.click(screen.getByRole("button", { name: "Show password" }));
  expect(password.type).toBe("text");

  await user.type(screen.getByLabelText("Email"), "asha@example.com");
  await user.type(password, "x");
  server.override["POST /auth/login"] = () => json(429, { error: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 45 });
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect((await screen.findByRole("alert")).textContent).toContain("about 45 seconds");

  server.override["POST /auth/login"] = () => Promise.reject(new TypeError("Failed to fetch"));
  await user.type(password, "x");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("couldn’t reach the server"));
});

test("a signed-out visitor sent to the profile signs in and comes back to it", async () => {
  api();
  open("#/profile");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Welcome back" });
  await user.type(screen.getByLabelText("Email"), "asha@example.com");
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("heading", { level: 1, name: "Profile" });
  expect(window.location.hash).toBe("#/profile");
});

test("signing out ends the session, forgets the user, and the profile is no longer reachable", async () => {
  const server = api({ session: true, profile: { fullName: "Asha Rao", diet: "veg" } });
  open("#/profile");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByDisplayValue("Asha Rao");
  expect(screen.getByText("asha@example.com")).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "Sign out" }));
  await screen.findByRole("link", { name: "Sign in" });
  expect(server.of("POST", "/auth/logout")).toHaveLength(1);
  expect(server.state.session).toBe(false);
  expect(screen.queryByText("asha@example.com")).toBeNull();
  expect(screen.queryByDisplayValue("Asha Rao")).toBeNull();

  open("#/profile");
  await screen.findByRole("heading", { name: "Welcome back" });
});

test("if sign-out fails the visitor stays signed in and is told", async () => {
  const server = api({ session: true });
  server.override["POST /auth/logout"] = () => Promise.reject(new TypeError("Failed"));
  open("#/profile");
  render(<App />);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Sign out" }));
  expect((await screen.findByRole("alert")).textContent).toContain("still signed in");
  expect(screen.getByRole("link", { name: "Profile" })).toBeTruthy();
});

test("personal details send only what changed", async () => {
  const server = api({ session: true, profile: { fullName: "Asha", address: "12 Lake Rd" } });
  open("#/profile");
  render(<App />);
  const user = userEvent.setup();
  const form = within(await screen.findByRole("form", { name: "Personal details" }));
  const save = form.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);

  await user.clear(form.getByLabelText("Full name"));
  await user.type(form.getByLabelText("Full name"), "Asha Rao");
  await user.clear(form.getByLabelText("Delivery address"));
  expect(save.disabled).toBe(false);
  await user.click(save);

  await waitFor(() => expect(server.of("PATCH", "/profile")).toHaveLength(1));
  expect(server.of("PATCH", "/profile")[0]!.body).toEqual({ fullName: "Asha Rao", address: null });
  expect(await form.findByText("Saved.")).toBeTruthy();
  expect(save.disabled).toBe(true);
});

test("food preferences: diet, allergens, budget and city are saved as the API expects", async () => {
  const server = api({ session: true, profile: { diet: "veg", allergens: ["dairy"], city: "bangalore" } });
  open("#/profile");
  render(<App />);
  const user = userEvent.setup();
  const form = within(await screen.findByRole("form", { name: "Food preferences" }));

  // The server's alias is shown as the city we serve, and is not a change by itself.
  expect((form.getByLabelText("City") as HTMLSelectElement).value).toBe("Bengaluru");
  expect((form.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
  expect((form.getByRole("radio", { name: "Vegetarian" }) as HTMLInputElement).checked).toBe(true);
  expect((form.getByRole("checkbox", { name: "Dairy" }) as HTMLInputElement).checked).toBe(true);

  await user.click(form.getByRole("radio", { name: "Jain" }));
  await user.click(form.getByRole("checkbox", { name: "Dairy" }));
  await user.click(form.getByRole("checkbox", { name: "Tree nut" }));
  await user.type(form.getByLabelText("Default budget (₹)"), "250.50");
  await user.selectOptions(form.getByLabelText("City"), "Pune");
  await user.click(form.getByRole("button", { name: "Save changes" }));

  await waitFor(() => expect(server.of("PATCH", "/profile")).toHaveLength(1));
  expect(server.of("PATCH", "/profile")[0]!.body).toEqual({ diet: "jain", allergens: ["tree_nut"], defaultBudget: 250.5, city: "Pune" });
  await form.findByText("Saved.");
});

test("an invalid budget is stopped before sending, and a city we don’t serve is flagged", async () => {
  const server = api({ session: true, profile: { diet: "veg", city: "Atlantis", defaultBudget: 300 } });
  open("#/profile");
  render(<App />);
  const user = userEvent.setup();
  const form = within(await screen.findByRole("form", { name: "Food preferences" }));
  expect(form.getByText(/“Atlantis” isn’t one we serve/)).toBeTruthy();
  expect((form.getByLabelText("City") as HTMLSelectElement).value).toBe("");

  for (const bad of ["abc", "-5", "12.345", "0", "1000000"]) {
    await user.clear(form.getByLabelText("Default budget (₹)"));
    await user.type(form.getByLabelText("Default budget (₹)"), bad);
    await user.click(form.getByRole("button", { name: "Save changes" }));
    expect(form.getByText(/Enter an amount/)).toBeTruthy();
  }
  expect(server.of("PATCH", "/profile")).toHaveLength(0);

  await user.clear(form.getByLabelText("Default budget (₹)"));
  await user.click(form.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(server.of("PATCH", "/profile")[0]?.body).toEqual({ defaultBudget: null }));
});

test("a rejected or failed save keeps what was typed and can be retried", async () => {
  const server = api({ session: true, profile: { fullName: "Asha" } });
  open("#/profile");
  render(<App />);
  const user = userEvent.setup();
  const form = within(await screen.findByRole("form", { name: "Personal details" }));
  await user.clear(form.getByLabelText("Full name"));
  await user.type(form.getByLabelText("Full name"), "Asha Rao");

  server.override["PATCH /profile"] = () => json(400, { error: "INVALID_INPUT", details: [{ field: "fullName", message: "Too big" }] });
  await user.click(form.getByRole("button", { name: "Save changes" }));
  expect((await form.findByRole("alert")).textContent).toContain("Nothing was saved");
  expect(form.getByText("Check the name.")).toBeTruthy();
  expect((form.getByLabelText("Full name") as HTMLInputElement).value).toBe("Asha Rao");

  server.override["PATCH /profile"] = () => Promise.reject(new TypeError("Failed"));
  await user.click(form.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(form.getByRole("alert").textContent).toContain("couldn’t reach the server"));

  server.override["PATCH /profile"] = undefined;
  await user.click(form.getByRole("button", { name: "Save changes" }));
  await form.findByText("Saved.");
  expect(server.state.profile.fullName).toBe("Asha Rao");
});

test("a profile that fails to load can be retried", async () => {
  const server = api({ session: true, profile: { fullName: "Asha" } });
  server.override["GET /profile"] = () => json(500, { error: "INTERNAL_ERROR" });
  open("#/profile");
  render(<App />);
  const user = userEvent.setup();
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t load your profile");
  server.override["GET /profile"] = undefined;
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByDisplayValue("Asha");
});

test("when the session expires, the user is signed out everywhere in the app and told why", async () => {
  const server = api({ session: true, profile: { fullName: "Asha" } });
  open("#/profile");
  render(<App />);
  const user = userEvent.setup();
  const form = within(await screen.findByRole("form", { name: "Personal details" }));
  await user.type(form.getByLabelText("Full name"), " Rao");

  server.state.session = false; // the server forgets the session
  await user.click(form.getByRole("button", { name: "Save changes" }));

  await screen.findByRole("link", { name: "Sign in" });
  expect(screen.queryByText("asha@example.com")).toBeNull();
  expect(screen.queryByDisplayValue("Asha Rao")).toBeNull();
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(screen.getAllByRole("alert").some((a) => a.textContent?.includes("session has expired"))).toBe(true);
});

test("when sign-in can’t be checked, browsing continues and Retry checks again", async () => {
  const server = api({ session: true });
  server.override["GET /auth/me"] = () => Promise.reject(new TypeError("Failed"));
  render(<App />);
  const user = userEvent.setup();
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t check whether you’re signed in");
  expect(screen.getByRole("searchbox")).toBeTruthy();

  server.override["GET /auth/me"] = undefined;
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByRole("link", { name: "Profile" });
  expect(screen.queryByText(/couldn’t check/)).toBeNull();
});

test("signed-out visitors can still browse discovery and open a menu", async () => {
  const server = api();
  server.override["GET /public/restaurants/R001/menu"] = () =>
    json(200, { restaurant: { id: "R001", name: "Spice Room", city: "Pune", cuisine: "South Indian", rating: 4.4, isOpen: true, openHours: null, priceBand: 2 }, total: 0, nextOffset: null, dishes: [] });
  open("#/restaurants/R001");
  render(<App />);
  await screen.findByRole("heading", { name: "This menu is empty" });
  expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
});

test("the catalog is still read without the session cookie", async () => {
  const server = api({ session: true });
  render(<App />);
  await waitFor(() => expect(server.calls.some((c) => c.path === "/public/restaurants")).toBe(true));
  expect(server.calls.filter((c) => c.path === "/public/restaurants").every((c) => c.credentials === "omit")).toBe(true);
});

test("helpers: form rules mirror the API, cities and aliases resolve, odd profiles are refused", () => {
  expect(validate("signin", "a@b.co", "x")).toEqual({});
  expect(validate("signup", "a@b.co", "1234567").password).toBeTruthy();
  expect(validate("signup", "a@b.co", "x".repeat(129)).password).toBeTruthy();
  expect(validate("signup", "a b@c.d", "12345678").email).toBeTruthy();
  expect(canonicalCity("Bombay", CITIES)).toBe("Mumbai");
  expect(canonicalCity(" new delhi ", CITIES)).toBe("Delhi");
  expect(canonicalCity("toString", CITIES)).toBeNull();
  expect(() => parseProfile({ profile: { diet: "keto", allergens: [], defaultBudget: null } })).toThrow();
  expect(() => parseProfile({ profile: { diet: null, allergens: [], defaultBudget: -1 } })).toThrow();
  expect(parseProfile({ profile: { fullName: "A\u202EB", diet: null, allergens: ["soy"], defaultBudget: 10 } }).fullName).toBe("A B");
});
