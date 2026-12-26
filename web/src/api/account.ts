/**
 * Account, session and profile calls. The session is an HttpOnly cookie the browser attaches by
 * itself: no token ever passes through this code, and nothing here writes to browser storage.
 */
import { CITY_ALIASES } from "../food/cuisines";
import { REQUEST_TIMEOUT_MS, readBody, UNREAD } from "./http";
import { currentSession } from "./session";

export type AccountFailureKind =
  | "invalid"
  | "invalid_credentials"
  | "email_taken"
  | "unauthenticated"
  | "rate_limited"
  | "forbidden"
  | "network"
  | "server"
  | "bad_response";

export class AccountError extends Error {
  override name = "AccountError";
  constructor(
    readonly kind: AccountFailureKind,
    /** Names of the fields the server rejected, never its wording. */
    readonly fields: string[] = [],
    readonly retryAfterSeconds?: number,
    /** The sign-in this request was sent under; see `session.ts`. */
    readonly session: number = currentSession(),
  ) {
    super(kind);
  }
}

export interface Account {
  email: string;
  createdAt: string | null;
}

export interface Profile {
  fullName: string | null;
  address: string | null;
  city: string | null;
  diet: "veg" | "jain" | "eggetarian" | "nonveg" | null;
  allergens: string[];
  defaultBudget: number | null;
}

/** Only these keys, and only what changed, are sent. `null` clears a field that may be cleared. */
export type ProfilePatch = Partial<Omit<Profile, "diet">> & { diet?: NonNullable<Profile["diet"]> };

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

async function call(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<{ status: number; body: unknown }> {
  const session = currentSession();
  const controller = new AbortController();
  // Bounds the whole exchange, body included: a server that sends headers and stalls can't hang sign-in or the session check.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(`/api${path}`, {
        method,
        credentials: "same-origin",
        headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      throw new AccountError("network", [], undefined, session);
    }
    const read = await readBody(response, controller.signal);
    // A refusal keeps its status when its body can't be read; a success with no readable body is no answer.
    if (read === UNREAD && response.ok) throw new AccountError("network", [], undefined, session);
    return settle(response, read === UNREAD ? null : read, session);
  } finally {
    clearTimeout(timer);
  }
}

function settle(response: Response, parsed: unknown, session: number): { status: number; body: unknown } {
  if (response.ok) return { status: response.status, body: parsed };

  const code = record(parsed)?.error;
  if (response.status === 429) {
    const seconds = Number(record(parsed)?.retryAfterSeconds ?? response.headers.get("retry-after"));
    throw new AccountError("rate_limited", [], Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined);
  }
  if (response.status === 401) throw new AccountError(code === "INVALID_CREDENTIALS" ? "invalid_credentials" : "unauthenticated", [], undefined, session);
  if (response.status === 409 && code === "EMAIL_TAKEN") throw new AccountError("email_taken");
  if (response.status === 403) throw new AccountError("forbidden");
  if (response.status === 400) {
    const details = record(parsed)?.details;
    const fields = Array.isArray(details)
      ? details.flatMap((item) => (typeof record(item)?.field === "string" ? [record(item)!.field as string] : []))
      : [];
    throw new AccountError("invalid", fields);
  }
  throw new AccountError("server");
}

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, max) || null : null;

function parseAccount(body: unknown): Account {
  const user = record(record(body)?.user);
  const email = text(user?.email, 254);
  if (!email) throw new AccountError("bad_response");
  return { email, createdAt: typeof user?.createdAt === "string" && !Number.isNaN(Date.parse(user.createdAt)) ? user.createdAt : null };
}

const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;

export function parseProfile(body: unknown): Profile {
  const raw = record(record(body)?.profile);
  if (!raw) throw new AccountError("bad_response");
  const diet = raw.diet === null ? null : DIETS.find((value) => value === raw.diet);
  const budget = raw.defaultBudget;
  if (
    diet === undefined ||
    !Array.isArray(raw.allergens) ||
    !(budget === null || (typeof budget === "number" && Number.isFinite(budget) && budget > 0 && budget <= 100_000))
  ) {
    throw new AccountError("bad_response");
  }
  return {
    fullName: text(raw.fullName, 100),
    address: text(raw.address, 500),
    city: text(raw.city, 80),
    diet,
    allergens: raw.allergens.filter((item): item is string => typeof item === "string").map((item) => item.slice(0, 30)),
    defaultBudget: budget,
  };
}

export const getAccount = async () => parseAccount((await call("GET", "/auth/me")).body);
export const signUp = async (email: string, password: string) => parseAccount((await call("POST", "/auth/signup", { email, password })).body);
export const signIn = async (email: string, password: string) => parseAccount((await call("POST", "/auth/login", { email, password })).body);
export const signOut = async () => void (await call("POST", "/auth/logout"));
export const getProfile = async () => parseProfile((await call("GET", "/profile")).body);
export const saveProfile = async (patch: ProfilePatch) => parseProfile((await call("PATCH", "/profile", patch)).body);

/** The same city names the server accepts: the six, plus its aliases for them. */
export function canonicalCity(value: string | null, cities: readonly string[]): string | null {
  if (!value) return null;
  const wanted = value.trim().toLowerCase();
  const target = Object.hasOwn(CITY_ALIASES, wanted) ? CITY_ALIASES[wanted]! : wanted;
  return cities.find((city) => city.toLowerCase() === target.toLowerCase()) ?? null;
}
