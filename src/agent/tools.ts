/**
 * The assistant's only way to the shop: the official MCP client, talking to this application's
 * MCP router over a private loopback listener with a credential made for one user and one use.
 */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import express from "express";
import { AppError } from "../errors.js";
import { errorHandler } from "../middleware/security.js";
import { mcpRouter, type McpLimits } from "../routes/mcp.js";
import type { Commerce } from "../services/policy.js";

const CALL_TIMEOUT_MS = 10_000;

export interface ToolResult {
  isError: boolean;
  data: Record<string, any>;
}

export interface ToolSession {
  tools: Tool[];
  /** Throws when no answer arrives; the call may still have taken effect. */
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

/** The limits of the authority a session acts on. They travel beside MCP, never inside a call. */
export interface Scope {
  /** Checked by the shop inside every change made through the session. */
  guard?: Commerce["guard"];
  changeGuard?: Commerce["changeGuard"];
  /** Epoch milliseconds after which no call should still be waited for. */
  deadline?: number;
}

export type OpenTools = (userId: string, scope?: Scope) => Promise<ToolSession>;

/** Time left for a call past its deadline, so that the shop's refusal still comes back. */
const GRACE_MS = 1000;

export type Gateway = OpenTools & {
  /** Revokes every credential and closes the listener. Nothing can be opened afterwards. */
  close(): Promise<void>;
};

export function mcpGateway(shop: Commerce, limits: McpLimits, { ttlMs = 10 * 60_000 } = {}): Gateway {
  // Held in memory only, and understood only by the private listener: the public /mcp
  // endpoint does not accept these.
  const credentials = new Map<string, { userId: string; expiresAt: number; scope: Scope }>();
  let listening: Promise<URL> | undefined;
  let server: Server | undefined;
  let closed = false;

  const findUser = async (token: string) => {
    const credential = credentials.get(token);
    if (credential && credential.expiresAt > Date.now()) return credential.userId;
    credentials.delete(token);
    return undefined;
  };

  // A request that passed authentication but whose credential is gone by now may change nothing.
  const revoked = async () => {
    throw new AppError(409, "TURN_SUPERSEDED");
  };
  const shopFor = (req: express.Request): Commerce => {
    const credential = credentials.get(req.headers.authorization?.split(" ")[1] ?? "");
    return credential
      ? { ...shop, guard: credential.scope.guard, changeGuard: credential.scope.changeGuard }
      : { ...shop, guard: revoked };
  };

  const listen = async () => {
    const app = express();
    app.disable("x-powered-by");
    app.use("/mcp", mcpRouter(shop, limits, {}, findUser, shopFor));
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    server.unref();
    return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  };

  const open: OpenTools = async (userId, scope = {}) => {
    if (closed) throw new Error("MCP gateway is closed");
    const url = await (listening ??= listen().catch((error) => {
      listening = undefined;
      throw error;
    }));
    const token = randomBytes(32).toString("base64url");
    // Sessions that were never closed leave nothing behind for longer than their lifetime.
    for (const [old, { expiresAt }] of credentials) if (expiresAt <= Date.now()) credentials.delete(old);
    credentials.set(token, { userId, expiresAt: Date.now() + ttlMs, scope });
    const client = new Client({ name: "twiggy-genie-agent", version: "0.1.0" });
    const close = async () => {
      credentials.delete(token);
      await client.close().catch(() => {});
    };
    try {
      await client.connect(
        new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
        { timeout: CALL_TIMEOUT_MS },
      );
      const { tools } = await client.listTools(undefined, { timeout: CALL_TIMEOUT_MS });
      return {
        tools,
        async call(name, args) {
          const left = scope.deadline === undefined ? CALL_TIMEOUT_MS : scope.deadline - Date.now();
          const timeout = Math.min(CALL_TIMEOUT_MS, Math.max(GRACE_MS, left));
          const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
          return { isError: result.isError === true, data: (result.structuredContent ?? {}) as Record<string, any> };
        },
        close,
      };
    } catch (error) {
      await close();
      throw error;
    }
  };

  return Object.assign(open, {
    async close() {
      closed = true;
      credentials.clear();
      await listening?.catch(() => {});
      if (!server?.listening) return;
      const stopped = new Promise<void>((resolve) => server!.close(() => resolve()));
      server.closeAllConnections();
      await stopped;
    },
  });
}
