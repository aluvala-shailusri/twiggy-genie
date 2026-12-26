/**
 * The Vercel Node.js Function: Express, unchanged, behind `api/twiggy.js`. The application, its database pool and
 * the model client are built once per warm instance and reused. Nothing here listens on a port, installs a signal
 * handler or ends the process: Vercel owns the process.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Express } from "express";
import { describeError } from "./errors.js";
import { createRuntime } from "./runtime.js";

let ready: Promise<Express> | undefined;

/** Built on the first request. A failure is not kept, so fixing a setting needs no redeploy of the code. */
function application() {
  ready ??= createRuntime({ serverless: true }).then(
    ({ app }) => app,
    (error) => {
      ready = undefined;
      throw error;
    },
  );
  return ready;
}

/**
 * Vercel adds helpers to the request and response: a lazy `body`, `query` and `cookies` that read the stream, and
 * `status`, `json`, `send` and `redirect` that would hide Express's own. Express and the body parsers must see the
 * plain Node objects, or a body would be consumed twice and replies would differ from every other deployment.
 */
export function plainNode(req: IncomingMessage, res: ServerResponse) {
  for (const [target, names] of [[req, ["body", "query", "cookies"]], [res, ["status", "send", "json", "redirect", "sendStatus"]]] as const) {
    for (const name of names) {
      const own = Object.getOwnPropertyDescriptor(target, name);
      if (own?.configurable) delete (target as unknown as Record<string, unknown>)[name];
    }
  }
}

/**
 * The `/api/:path*` and `/mcp/:path*` rewrites make Vercel append the matched path as a `path` query parameter, which the
 * strict query schemas reject. Only that parameter is removed, and only when it is exactly what the rewrite captured;
 * any other parameter, including a `path` a client chose, still reaches validation.
 */
export function withoutRewriteParam(req: IncomingMessage) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const captured = url.pathname.replace(/^\/(?:api|mcp)\//, "");
  if (captured === url.pathname || url.searchParams.get("path") !== captured) return;
  url.searchParams.delete("path");
  req.url = url.pathname + url.search;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  plainNode(req, res);
  withoutRewriteParam(req);
  // Resolves when the response is over, so that the platform does not treat a streaming reply as finished early.
  const finished = new Promise<void>((resolve) => res.once("close", resolve));
  try {
    (await application())(req, res);
  } catch (error) {
    console.error("Startup failed:", describeError(error));
    if (!res.headersSent) {
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
    }
    res.end(JSON.stringify({ error: "SERVICE_UNAVAILABLE" }));
  }
  await finished;
}
