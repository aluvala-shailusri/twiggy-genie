/** A configuration problem. Its message is written by this application and is safe to print. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * An expected refusal of a request. `code` is a stable identifier and `details` are
 * safe to return to the caller: both are chosen by this application.
 */
export class AppError extends Error {
  override name = "AppError";
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

// The only descriptions, besides ConfigError messages, that may reach the logs.
const KNOWN_CODES = new Map([
  ["ECONNREFUSED", "connection refused"],
  ["ECONNRESET", "connection reset"],
  ["ENOTFOUND", "host not found"],
  ["ETIMEDOUT", "connection timed out"],
  ["ENETUNREACH", "network unreachable"],
  ["EADDRINUSE", "port already in use"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "server certificate is not signed by the expected CA"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "server certificate is self-signed"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "server certificate could not be verified"],
  ["CERT_HAS_EXPIRED", "server certificate has expired"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "server certificate does not match the host name"],
  ["28000", "database authorisation failed"],
  ["28P01", "database password authentication failed"],
  ["3D000", "database does not exist"],
  ["23505", "unique constraint violated"],
  ["23514", "check constraint violated"],
  ["42501", "database permission denied"],
  ["42601", "SQL syntax error"],
  ["42P01", "database table is missing (have the migrations run?)"],
  ["53300", "too many database connections"],
]);

/**
 * One log-safe line for an error. Only this, never the error object, should reach the logs.
 * Nothing is copied from the error: its name, message, stack, cause and other properties
 * are untrusted. A recognised code selects a predefined line; everything else is generic.
 */
export function describeError(error: unknown): string {
  if (error instanceof ConfigError) return error.message;

  const code = (error as { code?: unknown } | null | undefined)?.code;
  const description = typeof code === "string" ? KNOWN_CODES.get(code) : undefined;
  return description ? `${code}: ${description}` : "Unexpected error";
}
