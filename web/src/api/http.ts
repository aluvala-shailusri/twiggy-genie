/**
 * One way to call the authenticated API. The session cookie is attached by the browser, never by
 * this code, and nothing about a response is trusted until a caller has checked it.
 */
import { currentSession } from "./session";

export class HttpError extends Error {
  override name = "HttpError";
  constructor(
    /** 0 when the server could not be reached. */
    readonly status: number,
    /** The server's stable `error` code, when it sent one. */
    readonly code: string | null,
    /** Everything else in the error body: untrusted. */
    readonly details: Record<string, unknown> = {},
    readonly retryAfterSeconds?: number,
    /** The sign-in this request was sent under; see `session.ts`. */
    readonly session: number = currentSession(),
  ) {
    super(code ?? String(status));
  }
  get network() {
    return this.status === 0;
  }
  get unauthenticated() {
    return this.status === 401;
  }
  get rateLimited() {
    return this.status === 429;
  }
}

export const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** How long any one request may take before it is given up on. A giving-up is "no answer", never "refused". */
export const REQUEST_TIMEOUT_MS = 20_000;

/** Marks a body that could not be read (broken, malformed, aborted or stalled). */
export const UNREAD = Symbol("unread");

/**
 * Reads a JSON body without ever outliving the request's own timer: the read is raced against the abort
 * signal, so a body that stalls, or a reader that ignores the signal, still ends. It never throws, so the
 * response status stays available to the caller whatever happened to the body.
 */
export async function readBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.status === 204) return null;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<typeof UNREAD>((resolve) => {
    onAbort = () => resolve(UNREAD);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([response.json().catch(() => null), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export async function request(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
  const session = currentSession();
  const controller = new AbortController();
  // The timer covers the whole exchange, body included, so a server that sends headers and then stalls can't hang a screen.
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
      throw new HttpError(0, null, {}, undefined, session);
    }
    // A refusal keeps its status even when its body can't be read: a 401 whose body stalls is still a 401.
    const parsed = await readBody(response, controller.signal);
    if (parsed === UNREAD && response.ok) throw new HttpError(0, null, {}, undefined, session);
    return settle(response, parsed === UNREAD ? null : parsed, session);
  } finally {
    clearTimeout(timer);
  }
}

function settle(response: Response, parsed: unknown, session: number): unknown {
  if (response.ok) return parsed;
  const raw = record(parsed) ?? {};
  const { error, ...details } = raw;
  const seconds = Number(raw.retryAfterSeconds ?? response.headers.get("retry-after"));
  throw new HttpError(
    response.status,
    typeof error === "string" ? error.slice(0, 60) : null,
    details,
    response.status === 429 && Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined,
    session,
  );
}

/** One short line, without control or direction characters. */
export const line = (value: unknown, max = 80): string | null =>
  typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, max) || null : null;

export const number = (value: unknown, min: number, max: number): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : null;
