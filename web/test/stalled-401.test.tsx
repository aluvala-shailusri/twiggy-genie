import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "../src/App";
import { AccountError, getAccount } from "../src/api/account";
import { HttpError, REQUEST_TIMEOUT_MS, request } from "../src/api/http";
import { currentSession, endSession } from "../src/api/session";
import { deferred, json, shop } from "./shop";

/**
 * A 401 is decided by its status line and the session it was sent under, never by whether its body could
 * be read. These tests make the body stall, break or never settle, and check the status survives.
 */
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
afterEach(() => vi.useRealTimers());

/** Headers arrive, then the body never does (a stream that never produces or ends). */
const stalled = (status: number) => new Response(new ReadableStream({ start() {} }), { status, headers: { "content-type": "application/json" } });
/** A body reader that ignores the abort signal altogether and never settles. */
const deaf = (status: number) => ({ status, ok: status < 400, headers: new Headers(), json: () => new Promise<never>(() => {}) }) as unknown as Response;
const malformed = (status: number) => new Response("{not json", { status });

const stub = (make: () => Response | Promise<Response>) => vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(make())));

async function outcome<T>(promise: Promise<T>): Promise<unknown> {
  const settled = promise.then(() => null, (error: unknown) => error);
  await advance(REQUEST_TIMEOUT_MS + 500);
  return settled;
}

// ------------------------------------------------------------ the request layer

test.each([
  ["a stalled body", stalled],
  ["a body reader that ignores the abort signal", deaf],
  ["a malformed body", malformed],
])("a 401 with %s is still a 401, stamped with the session that sent it", async (_name, make) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  stub(() => make(401));
  const sent = currentSession();
  const error = await outcome(request("GET", "/orders"));
  expect(error).toBeInstanceOf(HttpError);
  expect((error as HttpError).status).toBe(401);
  expect((error as HttpError).unauthenticated).toBe(true);
  expect((error as HttpError).network).toBe(false);
  expect((error as HttpError).session).toBe(sent);
});

test("a 401 whose body stalls keeps the session it was sent under, even after the session changed", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  stub(() => stalled(401));
  const sent = currentSession();
  const pending = outcome(request("GET", "/orders"));
  endSession(); // someone else signed in while the body was stalled
  const error = (await pending) as HttpError;
  expect(error.status).toBe(401);
  expect(error.session).toBe(sent);
  expect(error.session).not.toBe(currentSession());
});

test("other failures keep their status when the body stalls, and a success without a readable body is no answer", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  stub(() => stalled(500));
  expect(((await outcome(request("GET", "/orders"))) as HttpError).status).toBe(500);
  stub(() => stalled(409));
  expect(((await outcome(request("GET", "/orders"))) as HttpError).status).toBe(409);
  stub(() => stalled(200));
  const none = (await outcome(request("GET", "/orders"))) as HttpError;
  expect(none.status).toBe(0); // never read as a success, and never as a refusal
  stub(() => deaf(200));
  expect(((await outcome(request("GET", "/orders"))) as HttpError).network).toBe(true);
});

test("a request that never answers at all is bounded and reads as no answer; an aborted fetch is no answer either", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))));
  const error = (await outcome(request("GET", "/orders"))) as HttpError;
  expect(error.network).toBe(true);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new DOMException("aborted", "AbortError"))));
  expect(((await outcome(request("GET", "/orders"))) as HttpError).network).toBe(true);
});

// ------------------------------------------------------------ the account layer

test.each([
  ["a stalled body", stalled],
  ["a body reader that ignores the abort signal", deaf],
  ["a malformed body", malformed],
])("an account 401 with %s is still unauthenticated and keeps its session", async (_name, make) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  stub(() => make(401));
  const sent = currentSession();
  const error = (await outcome(getAccount())) as AccountError;
  expect(error).toBeInstanceOf(AccountError);
  expect(error.kind).toBe("unauthenticated");
  expect(error.session).toBe(sent);
});

test("account requests are bounded: a stalled success or a hung request ends as a network failure", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  stub(() => stalled(200));
  expect(((await outcome(getAccount())) as AccountError).kind).toBe("network");
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))));
  expect(((await outcome(getAccount())) as AccountError).kind).toBe("network");
  stub(() => stalled(503));
  expect(((await outcome(getAccount())) as AccountError).kind).toBe("server"); // not mistaken for a lost session
});

// ------------------------------------------------------------ the app

const open = (hash: string) => (window.location.hash = hash);
const expiredNotice = () => screen.queryByText(/Your session has expired/);
const login = (email: string) => () => json(200, { user: { email, createdAt: "2026-01-05T10:00:00Z" } });

async function start() {
  const server = shop();
  (server.state.profile as Record<string, unknown>).address = "12 Lake Rd";
  server.fill({ D1: 2 });
  open("#/checkout");
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(<App />);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await screen.findByRole("checkbox", { name: /I’ve checked the items/ });
  return { server, user };
}

/** Sends a placement whose answer is held back, so the account can change while it is out. */
async function placing(server: ReturnType<typeof shop>, user: ReturnType<typeof userEvent.setup>) {
  const wait = deferred();
  server.next("POST /orders", wait.answer);
  await user.click(await screen.findByRole("checkbox", { name: /I’ve checked the items/ }));
  await user.click(screen.getByRole("button", { name: /^Place order/ }));
  await waitFor(() => expect(server.of("POST", "/orders")).toHaveLength(1));
  return wait;
}

async function switchTo(server: ReturnType<typeof shop>, user: ReturnType<typeof userEvent.setup>, email: string) {
  open("#/profile");
  await user.click(await screen.findByRole("button", { name: "Sign out" }));
  await screen.findByRole("link", { name: "Sign in" });
  server.state.session = true;
  server.next("POST /auth/login", login(email));
  open("#/signin");
  await user.type(await screen.findByLabelText("Email"), email);
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("link", { name: "Profile" });
}

test("a current-session 401 whose body stalls still ends the session", async () => {
  const { server, user } = await start();
  const wait = await placing(server, user);
  server.state.session = false;
  wait.release(stalled(401));
  await advance(REQUEST_TIMEOUT_MS + 500);
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(screen.getAllByRole("alert").some((a) => a.textContent?.includes("session has expired"))).toBe(true);
});

test("a current-session 401 with a malformed body still ends the session", async () => {
  const { server, user } = await start();
  const wait = await placing(server, user);
  server.state.session = false;
  wait.release(malformed(401));
  await screen.findByRole("heading", { name: "Welcome back" });
  expect(screen.getAllByRole("alert").some((a) => a.textContent?.includes("session has expired"))).toBe(true);
});

test.each([
  ["another account", "ravi@example.com"],
  ["the same account signing straight back in", "asha@example.com"],
])("a stale 401 with a stalled body sent before %s signed in does not end the new session", async (_name, email) => {
  const { server, user } = await start();
  const wait = await placing(server, user);
  await switchTo(server, user, email);
  wait.release(stalled(401)); // the old request's headers arrive late, and its body never does
  await advance(REQUEST_TIMEOUT_MS + 500);
  expect(expiredNotice()).toBeNull();
  expect(screen.queryByRole("heading", { name: "Welcome back" })).toBeNull();
  open("#/profile");
  expect(await screen.findByText(email)).toBeTruthy();
});

test("a request that times out or is aborted while a different account is signed in changes nothing", async () => {
  const { server, user } = await start();
  const wait = await placing(server, user);
  await switchTo(server, user, "ravi@example.com");
  await advance(REQUEST_TIMEOUT_MS + 500); // the held request is given up on: no answer, never a 401
  void wait;
  expect(expiredNotice()).toBeNull();
  open("#/profile");
  expect(await screen.findByText("ravi@example.com")).toBeTruthy();
});
