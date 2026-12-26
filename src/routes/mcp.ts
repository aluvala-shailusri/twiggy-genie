import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  InitializeRequestSchema,
  JSONRPCMessageSchema,
  isJSONRPCRequest,
  ListToolsRequestSchema,
  McpError,
  PingRequestSchema,
  RequestIdSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import express, { Router, type ErrorRequestHandler, type Request, type Response } from "express";
import { z } from "zod";
import { describeError } from "../errors.js";
import { requireBearer } from "../middleware/auth.js";
import { failedAuthLimiter, trustedRequest, userLimiter, type HostPolicy, type Limit } from "../middleware/security.js";
import type { Commerce } from "../services/policy.js";
import { callTool, toolList } from "../tools/index.js";

export interface McpLimits {
  /** Requests per authenticated user. */
  mcp: Limit;
  /** Rejected bearer tokens per client address. */
  mcpFailedAuth: Limit;
}

const UNKNOWN_TOOL = new McpError(ErrorCode.InvalidParams, "Unknown tool").message;

/** Parameters are checked before the SDK sees them, because its validation errors quote its schemas. */
const REQUEST_SCHEMAS = new Map(
  Object.entries({
    initialize: InitializeRequestSchema,
    ping: PingRequestSchema,
    "tools/list": ListToolsRequestSchema,
    "tools/call": CallToolRequestSchema,
  }),
);

/** A well-formed request, whatever its parameters hold. JSON-RPC allows an object or an array. */
const ENVELOPE = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: RequestIdSchema,
  method: z.string(),
  params: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
});

/** Request headers the transport reads. Credentials and the rest stay out of the SDK. */
const TRANSPORT_HEADERS = ["accept", "content-type", "mcp-protocol-version"];

/**
 * The SDK copies thrown errors' messages and data into its responses. Only these fixed
 * descriptions may leave the server.
 */
export function sanitize(message: JSONRPCMessage): JSONRPCMessage {
  if (!("error" in message)) return message;
  const { code, message: text } = message.error;
  const safe =
    text === UNKNOWN_TOOL
      ? "Unknown tool"
      : code === ErrorCode.MethodNotFound
        ? "Method not found"
        : code === ErrorCode.InvalidParams
          ? "Invalid params"
          : "Internal error";
  return { ...message, error: { code, message: safe } };
}

function sendError(res: Response, status: number, code: number, message: string, id: string | number | null = null) {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id });
}

/**
 * A server bound to one user. `argumentsFor` gives a tool call's arguments as sent, by request ID: the SDK's
 * parsed copy silently drops a `__proto__` key, which would let that unknown argument pass the tool's strict schema.
 */
export function createServer(shop: Commerce, userId: string, argumentsFor: (requestId: string | number) => unknown) {
  const server = new Server({ name: "twiggy-genie", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolList }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const result = await callTool(shop, userId, params.name, argumentsFor(extra.requestId));
    if (!result) throw new McpError(ErrorCode.InvalidParams, "Unknown tool");
    return result;
  });
  return server;
}

/** Errors in the MCP pipeline, including body parsing and token lookup, as JSON-RPC. */
const mcpErrors: ErrorRequestHandler = (error, _req, res, _next) => {
  if (res.headersSent) {
    console.error("MCP request failed:", describeError(error));
    res.destroy();
    return;
  }
  // Body parser messages can quote the body, so none are logged or returned.
  const { status, type } = error as { status?: number; type?: string };
  if (type === "entity.parse.failed") return sendError(res, 400, ErrorCode.ParseError, "Parse error");
  if (status === 413) return sendError(res, 413, ErrorCode.InvalidRequest, "Request body too large");
  if (status && status >= 400 && status < 500) {
    return sendError(res, status, ErrorCode.InvalidRequest, "Invalid request");
  }
  console.error("MCP request failed:", describeError(error));
  sendError(res, 500, ErrorCode.InternalError, "Internal error");
};

/**
 * Stateless Streamable HTTP with JSON responses: no sessions and no event streams, so every
 * request authenticates on its own and gets a new server and transport.
 */
export function mcpRouter(
  shop: Commerce,
  limits: McpLimits,
  hosts: HostPolicy,
  /** Who a bearer token belongs to. Defaults to the stored MCP tokens. */
  findUser?: (token: string) => Promise<string | undefined>,
  /** The shop as this request may use it. Never chosen by anything in the request's body. */
  shopFor: (req: Request) => Commerce = () => shop,
) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  // The router is mounted on a prefix, but only the endpoint itself is MCP.
  router.use((req, res, next) => {
    if (req.path === "/") return next();
    res.status(404).json({ error: "NOT_FOUND" });
  });
  router.use(trustedRequest(hosts));
  router.use(failedAuthLimiter(limits.mcpFailedAuth));
  router.use(requireBearer(shop.db, findUser));
  router.use(userLimiter(limits.mcp));

  // Without sessions there is no event stream to open (GET) and no session to end (DELETE).
  router.use((req, res, next) => {
    if (req.method === "POST") return next();
    res.set("Allow", "POST");
    sendError(res, 405, -32000, "Method not allowed");
  });
  router.use((req, res, next) => {
    if (/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return next();
    sendError(res, 415, ErrorCode.InvalidRequest, "Content-Type must be application/json");
  });
  // Not strict, so that a scalar is an invalid request rather than a parse error.
  // The parser turns an empty body into {}, so note here that there was nothing to parse.
  router.use(
    express.json({
      limit: "16kb",
      strict: false,
      verify: (_req, res, buffer) => {
        (res as Response).locals.emptyBody = buffer.length === 0;
      },
    }),
  );

  router.use(async (req, res) => {
    // The client left while its token was being checked or its body read.
    if (res.destroyed) return;
    // The SDK skips this check on initialize. A version that is named in the header must be one we speak;
    // without the header, the version is negotiated from the body as before. The value is not echoed back.
    const named = req.headers["mcp-protocol-version"];
    if (named !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(String(named))) {
      return sendError(res, 400, -32000, `Bad Request: Unsupported protocol version (supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`);
    }
    const body: unknown = req.body;
    if (body === undefined || res.locals.emptyBody) return sendError(res, 400, ErrorCode.ParseError, "Parse error");
    // One request per HTTP call, so that the rate limit counts every operation.
    if (Array.isArray(body)) {
      return sendError(res, 400, ErrorCode.InvalidRequest, "Batch requests are not supported");
    }
    const message = JSONRPCMessageSchema.safeParse(body);
    if (!message.success) {
      const request = ENVELOPE.safeParse(body);
      if (!request.success) return sendError(res, 400, ErrorCode.InvalidRequest, "Invalid request");
      const { id, method } = request.data;
      return REQUEST_SCHEMAS.has(method)
        ? sendError(res, 200, ErrorCode.InvalidParams, "Invalid params", id)
        : sendError(res, 200, ErrorCode.MethodNotFound, "Method not found", id);
    }
    if (isJSONRPCRequest(message.data)) {
      const schema = REQUEST_SCHEMAS.get(message.data.method);
      if (schema && !schema.safeParse(message.data).success) {
        return sendError(res, 200, ErrorCode.InvalidParams, "Invalid params", message.data.id);
      }
    }

    const rawArguments = (body as { params?: { arguments?: unknown } }).params?.arguments;
    const server = createServer(shopFor(req), res.locals.userId, () => rawArguments);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const send = transport.send.bind(transport);
    transport.send = (outgoing, options) => send(sanitize(outgoing), options);
    res.on("close", () => {
      server.close().catch((error) => console.error("MCP request failed:", describeError(error)));
    });
    await server.connect(transport);

    const headers = new Headers();
    for (const name of TRANSPORT_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    // The transport does not route by URL; a fixed one keeps the client's Host out of it.
    const request = new Request("http://mcp.invalid/mcp", { method: "POST", headers });
    const response = await transport.handleRequest(request, { parsedBody: body });
    const text = await response.text();
    // The SDK reports its own unexpected exceptions with their text in `error.data`.
    if (text && JSON.parse(text).error?.data !== undefined) throw new Error("MCP transport failed");
    res.status(response.status);
    response.headers.forEach((value, name) => res.setHeader(name, value));
    res.end(text);
  });
  router.use(mcpErrors);

  return router;
}
