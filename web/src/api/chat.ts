/**
 * The Genie chat API, exactly as src/routes/chat.ts serves it. Nothing here is trusted until parsed,
 * and nothing is ever sent twice by this code: a lost answer is looked up, not replayed.
 */
import { HttpError, line, number, record, request } from "./http";
import { parseCart, type Cart } from "./cart";
import { currentSession } from "./session";

export interface Summary {
  conversationId: string;
  preview: string;
  updatedAt: string;
}

/** A dish Genie listed, as the catalog gave it when it was listed. Adding it to the cart is still judged by the server. */
export interface Suggestion {
  dishId: string;
  name: string;
  price: number;
  rating: number | null;
  vegType: "veg" | "egg" | "nonveg" | null;
  restaurantId: string | null;
  restaurantName: string;
}

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
  suggestions?: Suggestion[];
}

export function parseSuggestions(value: unknown): Suggestion[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 5).flatMap((item): Suggestion[] => {
    const r = record(item);
    const dishId = line(r?.dishId, 64);
    const name = line(r?.name, 80);
    const restaurantName = line(r?.restaurantName, 80);
    const price = number(r?.price, 0, 1_000_000);
    if (!dishId || !name || !restaurantName || price === null) return [];
    const rating = r?.rating === null || r?.rating === undefined ? null : number(r.rating, 0, 5);
    const vegType = r?.vegType === "veg" || r?.vegType === "egg" || r?.vegType === "nonveg" ? r.vegType : null;
    return [{ dishId, name, price, rating, vegType, restaurantId: line(r?.restaurantId, 64) ?? null, restaurantName }];
  });
}

export interface CardLine {
  name: string;
  quantity: number;
  lineTotal: number | null;
}

/** An order the assistant asks the user to approve. `challenge` is what the server wants quoted back. */
export interface Approval {
  approvalId: string;
  status: string;
  challenge: string | null;
  step: 1 | 2 | null;
  requiresSecondApproval: boolean;
  restaurant: string | null;
  items: CardLine[];
  total: number | null;
  address: string | null;
  orderId: string | null;
  failure: string | null;
}

export interface Proposal {
  proposalId: string;
  status: string;
  kind: "clear" | "update" | "replace" | string;
  restaurant: string | null;
  items: CardLine[];
  total: number | null;
  current: { restaurant: string | null; items: CardLine[]; total: number | null } | null;
  failure: string | null;
}

export interface Cancellation {
  cancellationId: string;
  status: string;
  challenge: string | null;
  orderId: string | null;
  failure: string | null;
}

export interface Reconciliation {
  operationId: string;
}

const bad = () => new HttpError(200, "BAD_RESPONSE");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

const cardLines = (value: unknown): CardLine[] =>
  Array.isArray(value)
    ? value.flatMap((item) => {
        const r = record(item);
        const name = line(r?.name);
        const quantity = number(r?.quantity, 0, 1000);
        return name && quantity !== null ? [{ name, quantity, lineTotal: number(r?.lineTotal, 0, 100_000_000) }] : [];
      })
    : [];

const restaurantName = (value: unknown) => line(record(value)?.name);

export function parseApproval(value: unknown): Approval {
  const r = record(value);
  const preview = record(r?.preview);
  if (!r || !isUuid(r.approvalId) || typeof r.status !== "string") throw bad();
  return {
    approvalId: r.approvalId,
    status: line(r.status, 30) ?? "",
    challenge: isUuid(r.challenge) ? r.challenge : null,
    step: r.step === 1 || r.step === 2 ? r.step : null,
    requiresSecondApproval: r.requiresSecondApproval === true,
    restaurant: restaurantName(preview?.restaurant),
    items: cardLines(preview?.items),
    total: number(preview?.total, 0, 100_000_000),
    address: line(preview?.address, 200),
    orderId: isUuid(r.orderId) ? r.orderId : null,
    failure: line(r.failure, 60),
  };
}

export function parseProposal(value: unknown): Proposal {
  const r = record(value);
  if (!r || !isUuid(r.proposalId) || typeof r.status !== "string") throw bad();
  const current = record(r.current);
  return {
    proposalId: r.proposalId,
    status: line(r.status, 30) ?? "",
    kind: line(r.kind, 20) ?? "update",
    restaurant: restaurantName(r.restaurant),
    items: cardLines(r.items),
    total: number(r.total, 0, 100_000_000),
    current: current ? { restaurant: restaurantName(current.restaurant), items: cardLines(current.items), total: number(current.total, 0, 100_000_000) } : null,
    failure: line(r.failure, 60),
  };
}

export function parseCancellation(value: unknown): Cancellation {
  const r = record(value);
  if (!r || !isUuid(r.cancellationId) || typeof r.status !== "string") throw bad();
  return {
    cancellationId: r.cancellationId,
    status: line(r.status, 30) ?? "",
    challenge: isUuid(r.challenge) ? r.challenge : null,
    orderId: isUuid(r.orderId) ? r.orderId : null,
    failure: line(r.failure, 60),
  };
}

const parseReconciliation = (value: unknown): Reconciliation => {
  const r = record(value);
  if (!r || !isUuid(r.operationId)) throw bad();
  return { operationId: r.operationId };
};

export interface Conversation {
  conversationId: string;
  messages: ChatMessage[];
  approval: Approval | null;
  cancellation: Cancellation | null;
  proposal: Proposal | null;
  reconciliation: Reconciliation | null;
}

const orNull = <T>(value: unknown, parse: (v: unknown) => T): T | null => (value === null || value === undefined ? null : parse(value));

export function parseConversation(value: unknown): Conversation {
  const r = record(value);
  if (!r || !isUuid(r.conversationId) || !Array.isArray(r.messages)) throw bad();
  const messages = r.messages.flatMap((m): ChatMessage[] => {
    const item = record(m);
    if (!item || (item.role !== "user" && item.role !== "assistant") || typeof item.text !== "string") return [];
    const suggestions = item.role === "assistant" ? parseSuggestions(item.suggestions) : [];
    return [{ role: item.role, text: item.text, ...(suggestions.length ? { suggestions } : {}) }];
  });
  return {
    conversationId: r.conversationId,
    messages,
    approval: orNull(r.approval, parseApproval),
    cancellation: orNull(r.cancellation, parseCancellation),
    proposal: orNull(r.cartProposal, parseProposal),
    reconciliation: orNull(r.cartReconciliation, parseReconciliation),
  };
}

export async function listConversations(cursor?: string): Promise<{ conversations: Summary[]; nextCursor: string | null }> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  const body = record(await request("GET", `/chat/conversations${query}`));
  if (!body || !Array.isArray(body.conversations)) throw bad();
  const conversations = body.conversations.flatMap((item): Summary[] => {
    const r = record(item);
    return r && isUuid(r.conversationId) && typeof r.updatedAt === "string"
      ? [{ conversationId: r.conversationId, preview: line(r.preview, 80) ?? "", updatedAt: r.updatedAt }]
      : [];
  });
  return { conversations, nextCursor: typeof body.nextCursor === "string" ? body.nextCursor : null };
}

export async function createConversation(): Promise<string> {
  const id = record(await request("POST", "/chat/conversations", {}))?.conversationId;
  if (!isUuid(id)) throw bad();
  return id;
}

export const getConversation = async (id: string) => parseConversation(await request("GET", `/chat/conversations/${encodeURIComponent(id)}`));

const path = (conversationId: string, rest: string) => `/chat/conversations/${encodeURIComponent(conversationId)}/${rest}`;

export async function decideApproval(conversationId: string, approval: Approval, decision: "approve" | "reject") {
  if (!approval.challenge) throw bad();
  const body = record(await request("POST", path(conversationId, `approvals/${approval.approvalId}`), { decision, challenge: approval.challenge }));
  return { approval: parseApproval(body?.approval) };
}

export async function decideProposal(conversationId: string, proposalId: string, decision: "confirm" | "keep") {
  const body = record(await request("POST", path(conversationId, `cart-proposals/${proposalId}`), { decision }));
  return { proposal: parseProposal(body?.proposal) };
}

export async function decideCancellation(conversationId: string, cancellation: Cancellation, decision: "approve" | "reject") {
  if (!cancellation.challenge) throw bad();
  const body = record(await request("POST", path(conversationId, `cancellations/${cancellation.cancellationId}`), { decision, challenge: cancellation.challenge }));
  return { cancellation: parseCancellation(body?.cancellation ?? body?.approval) };
}

/** The cart as the server shows it for review, and the one-time token for confirming that very cart. */
export interface CartReview {
  operationId: string;
  challenge: string;
  expiresAt: string | null;
  cart: Cart;
}

/** First step of settling a cart change with no known result. Shows the cart; changes nothing. */
export async function reviewCartOperation(conversationId: string, operationId: string): Promise<CartReview> {
  const body = record(await request("POST", path(conversationId, `cart-operations/${operationId}/review`), {}));
  if (!body || !isUuid(body.operationId) || !isUuid(body.challenge)) throw bad();
  return { operationId: body.operationId, challenge: body.challenge, expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : null, cart: parseCart(body) };
}

/** Second step. Only the user's explicit confirmation calls this, quoting the challenge of the review they saw. */
export async function reconcileCartOperation(conversationId: string, operationId: string, challenge: string): Promise<{ cart: Cart }> {
  const body = await request("POST", path(conversationId, `cart-operations/${operationId}/reconcile`), { challenge });
  return { cart: parseCart(body) };
}

/** What the server announced during one turn. Unknown events are dropped. */
export type TurnEvent =
  | { type: "tool_start"; tool: string }
  | { type: "tool_result"; tool: string; ok: boolean; empty?: boolean }
  | { type: "message"; text: string }
  | { type: "suggestions"; items: Suggestion[] }
  | { type: "approval"; approval: Approval }
  | { type: "proposal"; proposal: Proposal }
  | { type: "cancellation"; cancellation: Cancellation }
  | { type: "reconciliation"; reconciliation: Reconciliation }
  | { type: "restriction" };

function toEvent(name: string, data: unknown): TurnEvent | null {
  const r = record(data);
  try {
    switch (name) {
      case "tool_start":
        return { type: "tool_start", tool: line(r?.tool, 60) ?? "tool" };
      case "tool_result":
        const found = record(r?.result)?.restaurants;
        // A finished search that matched nothing is not a successful match.
        const empty = r?.tool === "search_restaurants" && Array.isArray(found) && found.length === 0;
        return { type: "tool_result", tool: line(r?.tool, 60) ?? "tool", ok: r?.ok === true, ...(empty ? { empty } : {}) };
      case "suggestions":
        return { type: "suggestions", items: parseSuggestions(r?.items) };
      case "message_delta":
        return typeof r?.text === "string" ? { type: "message", text: r.text } : null;
      case "approval_required":
        return { type: "approval", approval: parseApproval(data) };
      case "cart_replacement_confirmation_required":
        return { type: "proposal", proposal: parseProposal(data) };
      case "cancel_confirmation_required":
        return { type: "cancellation", cancellation: parseCancellation(data) };
      case "cart_reconciliation_required":
        return { type: "reconciliation", reconciliation: parseReconciliation(data) };
      case "restriction_clarification_required":
        return { type: "restriction" };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * How a turn ended. "interrupted" means the answer was lost: the server may or may not have done
 * what was asked, so the caller must look at the conversation and must not send the message again.
 */
export type TurnEnd =
  | { kind: "complete" }
  | { kind: "error"; code: string }
  | { kind: "interrupted" }
  | { kind: "refused"; error: HttpError };

export async function sendMessage(
  conversationId: string,
  message: { messageId: string; message: string },
  onEvent: (event: TurnEvent) => void,
  signal: AbortSignal,
): Promise<TurnEnd> {
  const session = currentSession();
  let response: Response;
  try {
    response = await fetch(`/api${path(conversationId, "messages")}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { accept: "text/event-stream", "content-type": "application/json" },
      body: JSON.stringify(message),
      signal,
    });
  } catch {
    return { kind: "interrupted" };
  }
  if (!response.ok) {
    const body = record(await response.json().catch(() => null));
    const code = typeof body?.error === "string" ? body.error.slice(0, 60) : null;
    return { kind: "refused", error: new HttpError(response.status, code, {}, undefined, session) };
  }
  if (!response.body) return { kind: "interrupted" };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: !done });
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        if (!block || block.startsWith(":")) continue;
        const lines = block.split("\n");
        const name = lines.find((l) => l.startsWith("event: "))?.slice(7) ?? "";
        const raw = lines.find((l) => l.startsWith("data: "))?.slice(6) ?? "";
        let data: unknown = null;
        try {
          data = JSON.parse(raw);
        } catch {
          continue;
        }
        if (name === "complete") return { kind: "complete" };
        if (name === "error") return { kind: "error", code: line(record(data)?.code, 60) ?? "INTERNAL_ERROR" };
        const event = toEvent(name, data);
        if (event) onEvent(event);
      }
      if (done) return { kind: "interrupted" };
    }
  } catch {
    return { kind: "interrupted" };
  } finally {
    void reader.cancel().catch(() => {});
  }
}
