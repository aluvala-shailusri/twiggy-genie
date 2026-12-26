import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "../src/App";
import { deferred, json, shop } from "./shop";

/**
 * A 401 can only end the session its request was sent under. These tests send a request as one
 * person, change who is signed in while it is still out, and only then let its 401 arrive.
 */
const open = (hash: string) => (window.location.hash = hash);
const KEY = "twiggy.pendingPlacement";
const expiredNotice = () => screen.queryByText(/Your session has expired/);

afterEach(() => vi.useRealTimers());

type User = ReturnType<typeof userEvent.setup>;
const login = (email: string) => () => json(200, { user: { email, createdAt: "2026-01-05T10:00:00Z" } });

/** Signs the current person out, then signs `email` in, the way a visitor would. */
async function switchTo(server: ReturnType<typeof shop>, user: User, email: string) {
  open("#/profile");
  await user.click(await screen.findByRole("button", { name: "Sign out" }));
  await screen.findByRole("link", { name: "Sign in" });
  server.state.session = true; // the next person's cookie
  server.next("POST /auth/login", login(email));
  open("#/signin");
  await user.type(await screen.findByLabelText("Email"), email);
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("link", { name: "Profile" });
}

/** Who the app says is signed in, as the profile page shows it. */
async function whoIs(email: string) {
  open("#/profile");
  expect(await screen.findByText(email)).toBeTruthy();
}

const unauthenticated = () => json(401, { error: "UNAUTHENTICATED" });

/**
 * Each scenario starts a request as the first person and leaves it unanswered. A review and an orders
 * list are also protected by their screen having been left; a placement, an order refresh and a
 * cancellation are not, and only the session binding stops those.
 */
const scenarios: Array<[string, (server: ReturnType<typeof shop>, user: User) => Promise<ReturnType<typeof deferred>>]> = [
  [
    "a placement",
    async (server, user) => {
      const wait = deferred();
      server.next("POST /orders", wait.answer);
      await user.click(await screen.findByRole("checkbox", { name: /I’ve checked the items/ }));
      await user.click(screen.getByRole("button", { name: /^Place order/ }));
      await waitFor(() => expect(server.of("POST", "/orders")).toHaveLength(1));
      return wait;
    },
  ],
  [
    "a checkout review",
    async (server) => {
      const wait = deferred();
      server.next("POST /orders/preview", wait.answer);
      open("#/cart");
      await screen.findByRole("heading", { level: 1, name: /cart/i });
      open("#/checkout");
      await waitFor(() => expect(server.of("POST", "/orders/preview")).toHaveLength(2));
      return wait;
    },
  ],
  [
    "an orders list",
    async (server) => {
      const wait = deferred();
      server.next("GET /orders", wait.answer);
      open("#/orders");
      await waitFor(() => expect(server.of("GET", "/orders")).toHaveLength(1));
      return wait;
    },
  ],
  [
    "an order refresh",
    async (server, user) => {
      open("#/orders/00000000-0000-4000-9000-000000000002");
      await screen.findByRole("list", { name: "Order progress" });
      const wait = deferred();
      server.next("GET /orders/00000000-0000-4000-9000-000000000002", wait.answer);
      await user.click(screen.getByRole("button", { name: "Refresh status" }));
      await waitFor(() => expect(server.of("GET", "/orders/00000000-0000-4000-9000-000000000002")).toHaveLength(2));
      return wait;
    },
  ],
  [
    "a cancellation",
    async (server, user) => {
      open("#/orders/00000000-0000-4000-9000-000000000002");
      await screen.findByRole("list", { name: "Order progress" });
      const wait = deferred();
      server.next("POST /orders/00000000-0000-4000-9000-000000000002/cancel", wait.answer);
      await user.click(screen.getByRole("button", { name: "Cancel order" }));
      await user.click(screen.getAllByRole("button", { name: "Cancel order" }).at(-1)!);
      await waitFor(() => expect(server.of("POST", "/orders/00000000-0000-4000-9000-000000000002/cancel")).toHaveLength(1));
      return wait;
    },
  ],
];

async function start() {
  const server = shop();
  (server.state.profile as Record<string, unknown>).address = "12 Lake Rd";
  server.fill({ D1: 2 });
  const at = new Date().toISOString();
  const item = { dishId: "D1", name: "Idli", quantity: 2, unitPrice: 100, lineTotal: 200 };
  server.state.orders = [{ orderId: "00000000-0000-4000-9000-000000000002", restaurant: { id: "R1", name: "Spice Room" }, status: "PREPARING", items: [item], total: 200, etaMinutes: 40, address: "12 Lake Rd", placedAt: at, timeline: [{ status: "PLACED", at }, { status: "PREPARING", at }] }];
  open("#/checkout");
  render(<App />);
  await screen.findByRole("checkbox", { name: /I’ve checked the items/ });
  return { server, user: userEvent.setup() };
}

test.each(scenarios)("a late 401 for %s sent as the previous account does not end the next account's session", async (_name, begin) => {
  const { server, user } = await start();
  const wait = await begin(server, user);
  await switchTo(server, user, "ravi@example.com");
  // Whatever the next person has in flight or stored is theirs alone.
  window.sessionStorage.setItem(KEY, JSON.stringify([{ confirmationId: "conf-ravi", owner: "ravi@example.com", sentAt: Date.now() }]));

  wait.release(await unauthenticated());
  await new Promise((r) => setTimeout(r, 40));

  expect(expiredNotice()).toBeNull();
  expect(screen.queryByRole("heading", { name: "Welcome back" })).toBeNull();
  await whoIs("ravi@example.com");
  expect(JSON.parse(window.sessionStorage.getItem(KEY)!)[0].confirmationId).toBe("conf-ravi");
});

test("a late 401 sent before signing out and straight back in as the same account is ignored too", async () => {
  const { server, user } = await start();
  const wait = await scenarios[0]![1](server, user);
  await switchTo(server, user, "asha@example.com");
  wait.release(await unauthenticated());
  await new Promise((r) => setTimeout(r, 40));
  expect(expiredNotice()).toBeNull();
  await whoIs("asha@example.com");
});

test.each(scenarios)("a 401 for %s on the session that is still current does end it, and says so", async (_name, begin) => {
  const { server, user } = await start();
  const wait = await begin(server, user);
  server.state.session = false; // the server forgot this very session
  wait.release(await unauthenticated());
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(screen.getAllByRole("alert").some((a) => a.textContent?.includes("session has expired"))).toBe(true);
  expect(screen.queryByText("asha@example.com")).toBeNull();
});
