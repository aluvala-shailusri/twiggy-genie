import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { ipKeyGenerator, rateLimit, type AugmentedRequest, type Options, type Store } from "express-rate-limit";
import { z } from "zod";
import { AppError, ConfigError, describeError } from "../errors.js";
import { invalidInput } from "../validation.js";

/** Rejects cross-site writes. Browsers send Origin on them; other clients usually send none. */
export const sameOrigin: RequestHandler = (req, res, next) => {
  const origin = req.headers.origin;
  if (req.method !== "GET" && req.method !== "HEAD" && origin !== undefined) {
    if (!URL.canParse(origin) || new URL(origin).host !== req.host) {
      res.status(403).json({ error: "CROSS_ORIGIN_REQUEST" });
      return;
    }
  }
  next();
};

export interface HostPolicy {
  /** `name` or `name:port`. A name without a port matches any port. */
  allowedHosts?: string[];
  /** Exact origins, such as `https://app.example.com`. */
  allowedOrigins?: string[];
  /** Outside production the loopback names are allowed as hosts too; in it they never pass. */
  production?: boolean;
}

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const HOST = /^(\[[0-9a-f:.]+\]|[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)(?::\d{1,5})?$/;

/** Splits a comma-separated environment variable. */
export const list = (value = "") => value.split(",").map((item) => item.trim()).filter(Boolean);

/** Loopback and unspecified addresses. IPv4 rules also cover the IPv4-mapped IPv6 forms. */
const LOCAL_ADDRESSES = new BlockList();
LOCAL_ADDRESSES.addSubnet("127.0.0.0", 8, "ipv4");
LOCAL_ADDRESSES.addSubnet("0.0.0.0", 8, "ipv4");
LOCAL_ADDRESSES.addAddress("::1", "ipv6");
LOCAL_ADDRESSES.addAddress("::", "ipv6");
// 127.0.0.0/8 again, in the IPv4-compatible and NAT64 forms.
LOCAL_ADDRESSES.addSubnet("::7f00:0", 104, "ipv6");
LOCAL_ADDRESSES.addSubnet("64:ff9b::7f00:0", 104, "ipv6");

/** Names that operating systems give the local machine, besides `*.localhost`. */
const LOCAL_NAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "localhost4",
  "localhost4.localdomain4",
  "localhost6",
  "localhost6.localdomain6",
  "ip6-localhost",
  "ip6-loopback",
]);

const isLocalAddress = (address: string) => {
  const family = isIP(address);
  return family !== 0 && LOCAL_ADDRESSES.check(address, family === 4 ? "ipv4" : "ipv6");
};

/**
 * The host name as a URL parser reads it, so that `127.1`, `0x7f000001` or
 * `[0:0:0:0:0:0:0:1]` compare as what they stand for. Undefined when it is not a host.
 */
function canonicalName(name: string) {
  const url = `http://${name}`;
  if (!URL.canParse(url)) return undefined;
  return new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

/** Whether a host name stands for the local machine. One that cannot be read counts as if it did. */
function isLocalName(name: string) {
  const host = canonicalName(name);
  return !host || LOCAL_NAMES.has(host) || host.endsWith(".localhost") || isLocalAddress(host);
}

const isLocalOrigin = (origin: string) => !URL.canParse(origin) || isLocalName(new URL(origin).hostname);

const localMachine = (setting: string) =>
  new ConfigError(`${setting} must not name the local machine in production.`);

/** Refuses settings that could never match, or that open a deployment to loopback names. */
export function checkHostPolicy({ allowedHosts = [], allowedOrigins = [], production = false }: HostPolicy) {
  if (production && allowedHosts.length === 0) throw new ConfigError("ALLOWED_HOSTS is required in production.");
  for (const entry of allowedHosts) {
    const name = HOST.exec(entry.toLowerCase())?.[1];
    if (!name) throw new ConfigError("ALLOWED_HOSTS entries must be host or host:port, without scheme or path.");
    if (production && isLocalName(name)) throw localMachine("ALLOWED_HOSTS");
  }
  for (const entry of allowedOrigins) {
    if (!URL.canParse(entry) || !/^https?:/.test(entry) || new URL(entry).origin !== entry) {
      throw new ConfigError("ALLOWED_ORIGINS entries must be exact origins such as https://app.example.com.");
    }
    if (production && isLocalOrigin(entry)) throw localMachine("ALLOWED_ORIGINS");
  }
}

type Resolve = (name: string) => Promise<{ address: string }[]>;

/**
 * Production only, once at startup: refuses a listed name that resolves to the local machine.
 * Run `checkHostPolicy` first. A name that does not resolve is accepted, so that a DNS
 * outage cannot keep the server down.
 */
export async function checkHostResolution(
  { allowedHosts = [], allowedOrigins = [], production = false }: HostPolicy,
  resolve: Resolve = (name) => lookup(name, { all: true }),
) {
  if (!production) return;
  const listed = [
    ...allowedHosts.map((entry) => ["ALLOWED_HOSTS", HOST.exec(entry.toLowerCase())![1]!] as const),
    ...allowedOrigins.map((entry) => ["ALLOWED_ORIGINS", new URL(entry).hostname] as const),
  ];
  for (const [setting, entry] of listed) {
    const name = canonicalName(entry)!;
    if (isIP(name)) continue;
    const addresses = await resolve(name).catch(() => []);
    if (addresses.some(({ address }) => isLocalAddress(address))) throw localMachine(setting);
  }
}

/**
 * For routes open to non-browser clients: the Host must be trusted, and a request that
 * carries an Origin must come from an allowlisted one. Only the Host header itself is read;
 * X-Forwarded-Host is ignored whatever the proxy setting.
 */
export function trustedRequest({ allowedHosts = [], allowedOrigins = [], production = false }: HostPolicy): RequestHandler {
  const hosts = new Set(allowedHosts.map((entry) => entry.toLowerCase()));
  if (!production) for (const name of LOOPBACK) hosts.add(name);
  const origins = new Set(production ? allowedOrigins.filter((origin) => !isLocalOrigin(origin)) : allowedOrigins);

  return (req, res, next) => {
    const sent = req.headersDistinct.host;
    const host = sent?.length === 1 ? sent[0]!.toLowerCase() : "";
    const name = HOST.exec(host)?.[1];
    if (!name || (production && isLocalName(name)) || !(hosts.has(host) || hosts.has(name))) {
      res.status(403).json({ error: "UNTRUSTED_HOST" });
      return;
    }
    const { origin } = req.headers;
    if (origin !== undefined && !origins.has(origin)) {
      res.status(403).json({ error: "CROSS_ORIGIN_REQUEST" });
      return;
    }
    next();
  };
}

export interface Limit {
  windowMs: number;
  limit: number;
  skipSuccessfulRequests?: boolean;
  /** Where hits are counted. Without one, in this process's memory (see `withSharedCounters` for a shared one). */
  store?: Store;
}

/**
 * Held in memory unless the limit has a `store`: each process counts separately and a restart clears it. `req.ip` follows
 * the `trust proxy` setting, so forwarding headers count only behind a configured proxy.
 */
const build = (options: Limit, more: Partial<Options> = {}) =>
  rateLimit({
    ...options,
    ...more,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
      const reset = (req as AugmentedRequest).rateLimit?.resetTime?.getTime() ?? Date.now() + options.windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
      res.set("Retry-After", String(retryAfterSeconds));
      res.status(429).json({ error: "RATE_LIMIT_EXCEEDED", retryAfterSeconds });
    },
  });

/** Limit per client address. */
export const limiter = (options: Limit) => build(options);

/** Limit per signed-in user, or per client address without one. */
export const userLimiter = (options: Limit) =>
  build(options, { keyGenerator: (req, res) => res.locals.userId ?? ipKeyGenerator(req.ip ?? "") });

/** One limit across all users. */
export const sharedLimiter = (options: Limit) => build(options, { keyGenerator: () => "all" });

/** Limit on rejected credentials per client address; only 401 responses count. */
export const failedAuthLimiter = (options: Limit) =>
  build(options, { skipSuccessfulRequests: true, requestWasSuccessful: (_req, res) => res.statusCode !== 401 });

export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (res.headersSent) {
    // Express's default handler would log the whole error, so end the response here.
    console.error("Request failed:", describeError(error));
    res.destroy();
    return;
  }
  if (error instanceof AppError) {
    res.status(error.status).json({ error: error.code, ...error.details });
    return;
  }
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: "INVALID_INPUT", details: invalidInput(error) });
    return;
  }
  // Body parser errors. Their messages can quote the body, so they are not logged.
  const status = (error as { status?: number }).status;
  if (status && status >= 400 && status < 500) {
    res.status(status).json({ error: "INVALID_REQUEST" });
    return;
  }
  console.error("Request failed:", describeError(error));
  res.status(500).json({ error: "INTERNAL_ERROR" });
};
