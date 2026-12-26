/**
 * The assistant's only way to the shop: the official MCP client, talking to this application's MCP server over
 * the SDK's in-memory transport, bound to one user and one turn. There is no listener and no port, so it works
 * where a process cannot open one (serverless functions), and nothing outside the process can reach it. The
 * server is the same one that serves the public /mcp endpoint: same tools, schemas, validation and sanitised errors.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { AppError } from "../errors.js";
import { createServer, sanitize } from "../routes/mcp.js";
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

export function mcpGateway(shop: Commerce, { ttlMs = 10 * 60_000 }: { ttlMs?: number } = {}): Gateway {
  const sessions = new Set<ToolSession>();
  let closed = false;

  const open: OpenTools = async (userId, scope = {}) => {
    if (closed) throw new Error("MCP gateway is closed");
    const expiresAt = Date.now() + ttlMs;
    let live = true;
    const gone = () => !live || Date.now() >= expiresAt;
    // A call in flight when the session ends, or after its lifetime, may change nothing.
    const revoked = async () => {
      throw new AppError(409, "TURN_SUPERSEDED");
    };
    const sessionShop: Commerce = {
      ...shop,
      guard: async (client) => {
        if (gone()) await revoked();
        await scope.guard?.(client);
      },
      changeGuard: scope.changeGuard,
    };

    // The arguments exactly as the caller built them, by request ID, so that the server can check them raw.
    const raw = new Map<string | number, unknown>();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const sendFromClient = clientSide.send.bind(clientSide);
    clientSide.send = (message, options) => {
      if ("method" in message && message.method === "tools/call" && "id" in message) {
        raw.set(message.id, (message.params as { arguments?: unknown } | undefined)?.arguments);
      }
      return sendFromClient(message, options);
    };
    // Only fixed descriptions leave the server, as on the public endpoint.
    const sendFromServer = serverSide.send.bind(serverSide);
    serverSide.send = (message, options) => sendFromServer(sanitize(message), options);

    const server = createServer(sessionShop, userId, (id) => {
      const args = raw.get(id);
      raw.delete(id);
      return args;
    });
    const client = new Client({ name: "twiggy-genie-agent", version: "0.1.0" });
    const close = async () => {
      live = false;
      sessions.delete(session);
      await Promise.allSettled([client.close(), server.close()]);
    };
    let session!: ToolSession;
    try {
      await server.connect(serverSide);
      await client.connect(clientSide, { timeout: CALL_TIMEOUT_MS });
      const { tools } = await client.listTools(undefined, { timeout: CALL_TIMEOUT_MS });
      session = {
        tools,
        async call(name, args) {
          if (gone()) throw new Error("MCP session is closed");
          const left = scope.deadline === undefined ? CALL_TIMEOUT_MS : scope.deadline - Date.now();
          const timeout = Math.min(CALL_TIMEOUT_MS, Math.max(GRACE_MS, left));
          const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
          return { isError: result.isError === true, data: (result.structuredContent ?? {}) as Record<string, any> };
        },
        close,
      };
      sessions.add(session);
      return session;
    } catch (error) {
      await close();
      throw error;
    }
  };

  return Object.assign(open, {
    async close() {
      closed = true;
      await Promise.allSettled([...sessions].map((session) => session.close()));
    },
  });
}
