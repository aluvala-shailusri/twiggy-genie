/** Chat endpoints. Web session only: the assistant acts for the signed-in user. */
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { approvalView, decide } from "../agent/approval.js";
import { cancellationView, decideCancellation } from "../agent/cancellation.js";
import { conflicts, readOperation, requestHash } from "../agent/operations.js";
import {
  actionable,
  conversationProposals,
  decideProposal,
  type MarkedPart,
  proposalView,
  shownText,
} from "../agent/proposals.js";
import type { ModelProvider } from "../agent/provider.js";
import {
  claimTurn,
  createConversation,
  finishTurn,
  listConversations,
  MAX_LIST_LIMIT,
  openApproval,
  openCancellation,
  readConversation,
  reconcileCartOp,
  releaseTurn,
  reviewCartOp,
  unresolvedCartOp,
} from "../agent/store.js";
import { mcpGateway, type OpenTools } from "../agent/tools.js";
import { DEFAULT_TURN_LIMITS, runTurn, type Timing, type TurnLimits, type TurnOutcome } from "../agent/turn.js";
import { AppError, describeError } from "../errors.js";
import type { Commerce } from "../services/policy.js";
import { acceptUnsupported, readSafety, settingsView } from "../services/safety.js";
import { idSchema } from "../validation.js";

export interface AgentOptions {
  provider: ModelProvider;
  turnLimits?: Partial<TurnLimits>;
  /** Lets tests stand between the assistant and the MCP client. */
  wrapTools?: (open: OpenTools) => OpenTools;
  onTiming?: (timing: Timing) => void;
}

const messageSchema = z.strictObject({
  /** Chosen by the client. A resend with the same ID is not processed again. */
  messageId: z.uuid(),
  /** One per thing the user did, kept across every retry of it. Defaults to the message ID. */
  operationId: z.uuid().optional(),
  message: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .refine((value) => !value.includes("\0"), "Must not contain NUL characters"),
});
const decisionSchema = z.strictObject({ decision: z.enum(["approve", "reject"]), challenge: z.uuid() });

const proposalSchema = z.strictObject({ decision: z.enum(["confirm", "keep"]) });

const listSchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_LIST_LIMIT).default(MAX_LIST_LIMIT),
  cursor: z.string().min(1).max(200).optional(),
});

const reconcileSchema = z.strictObject({ challenge: z.uuid() });
const reviewSchema = z.strictObject({});
const acknowledgeSchema = z.strictObject({ unsupported: z.array(z.string().min(1).max(40)).min(1).max(50) });

const id = (value: unknown) => {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new AppError(404, "NOT_FOUND");
  return parsed.data;
};

export function chatRouter(
  shop: Commerce,
  agent: AgentOptions | undefined,
  session: RequestHandler,
  limits: { message: RequestHandler[]; other: RequestHandler },
  /** Registers what to release when the application stops. */
  onClose: (close: () => Promise<void>) => void = () => {},
) {
  const router = Router();
  router.use(session);
  if (!agent) {
    router.use((_req, res) => {
      res.status(503).json({ error: "AGENT_NOT_CONFIGURED" });
    });
    return router;
  }
  const turnLimits = { ...DEFAULT_TURN_LIMITS, ...agent.turnLimits };
  // A session outlives the longest turn that could be using it, and not much more.
  const gateway = mcpGateway(shop, { ttlMs: turnLimits.turnMs + 60_000 });
  onClose(gateway.close);
  const openTools = agent.wrapTools?.(gateway) ?? gateway;

  router.post("/conversations", limits.other, async (_req, res) => {
    res.status(201).json({ conversationId: await createConversation(shop.db, res.locals.userId) });
  });

  router.get("/conversations", limits.other, async (req, res) => {
    const { limit, cursor } = listSchema.parse(req.query);
    res.json(await listConversations(shop.db, res.locals.userId, limit, cursor));
  });

  router.get("/conversations/:id", limits.other, async (req, res) => {
    const conversation = await readConversation(shop.db, res.locals.userId, id(req.params.id));
    const proposals = await conversationProposals(shop.db, res.locals.userId, conversation.id, shop.now());
    const messages = conversation.turns.flat().flatMap((content) => {
      const text = (content.parts ?? []).map((part) => (part.thought ? "" : shownText(part, proposals))).join("");
      const suggestions = (content.parts ?? []).flatMap((part: MarkedPart) => part.suggest ?? []);
      return text ? [{ role: content.role === "model" ? "assistant" : "user", text, ...(suggestions.length ? { suggestions } : {}) }] : [];
    });
    const approval = await openApproval(shop.db, res.locals.userId, conversation.id, shop.now());
    const cancellation = await openCancellation(shop.db, res.locals.userId, conversation.id, shop.now());
    const proposal = actionable(proposals);
    const operation = await unresolvedCartOp(shop.db, res.locals.userId);
    res.json({
      conversationId: conversation.id,
      messages,
      approval: approval ? approvalView(approval) : null,
      cancellation: cancellation ? cancellationView(cancellation) : null,
      cartProposal: proposal ? proposalView(proposal) : null,
      cartReconciliation:
        operation?.conversation_id === conversation.id
          ? { operationId: operation.id, requested: operation.args }
          : null,
      safetySettings: settingsView(await readSafety(shop.db, res.locals.userId)),
    });
  });

  router.post("/conversations/:id/messages", ...limits.message, async (req, res) => {
    const userId: string = res.locals.userId;
    const conversationId = id(req.params.id);
    const body = messageSchema.parse(req.body);
    const { messageId, operationId = messageId, message } = body;

    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) gone.abort();
    });
    const lease = turnLimits.turnMs * 2;
    const { conversation, token } = await claimTurn(shop.db, userId, conversationId, messageId, lease).catch(
      async (error) => {
        // A resend that asks for something else is a conflict, not a duplicate.
        if (error instanceof AppError && error.code === "DUPLICATE_MESSAGE") {
          const operation = await readOperation(shop.db, userId, operationId);
          if (operation && conflicts(operation, requestHash(message))) throw new AppError(409, "OPERATION_CONFLICT");
        }
        throw error;
      },
    );
    if (res.destroyed) gone.abort();

    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" });
    res.flushHeaders();
    const emit = (event: string, data: Record<string, unknown>) => {
      if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // Keeps proxies from closing the stream while the model is slow.
    const heartbeat = setInterval(() => !res.destroyed && res.write(": ping\n\n"), 15_000);
    let outcome: TurnOutcome | undefined;
    try {
      outcome = await runTurn({
        shop,
        provider: agent.provider,
        openTools,
        limits: turnLimits,
        userId,
        conversation,
        token,
        message,
        messageId,
        operationId,
        namedOperation: body.operationId !== undefined,
        signal: gone.signal,
        emit,
        onTiming: agent.onTiming,
      });
    } finally {
      // Success is announced only once the turn is saved.
      let problem: string | undefined;
      try {
        const forget = outcome?.turn ? undefined : messageId;
        const saved = await finishTurn(
          shop.db,
          conversation,
          token,
          outcome?.turn,
          outcome?.usage ?? { promptTokens: 0, outputTokens: 0 },
          forget,
        );
        if (!saved) problem = "CONVERSATION_SUPERSEDED";
      } catch (error) {
        console.error("Saving a conversation failed:", describeError(error));
        problem = "PERSISTENCE_FAILED";
        // Cart operations and approvals are recorded separately and keep their state.
        await releaseTurn(shop.db, conversation.id, token).catch(() => {});
      }
      if (problem || !outcome) {
        emit("error", { code: problem ?? "INTERNAL_ERROR" });
      } else {
        if (outcome.reply) emit("message_delta", { ...outcome.reply });
        emit(outcome.end.event, outcome.end.data);
      }
      clearInterval(heartbeat);
      res.end();
    }
  });

  router.post("/conversations/:id/approvals/:approvalId", limits.other, async (req, res) => {
    const conversationId = id(req.params.id);
    const approvalId = id(req.params.approvalId);
    const decision = decisionSchema.parse(req.body);
    res.json(await decide(shop, openTools, res.locals.userId, conversationId, approvalId, decision));
  });

  router.post("/conversations/:id/cancellations/:cancellationId", limits.other, async (req, res) => {
    const conversationId = id(req.params.id);
    const cancellationId = id(req.params.cancellationId);
    const decision = decisionSchema.parse(req.body);
    res.json(await decideCancellation(shop, openTools, res.locals.userId, conversationId, cancellationId, decision));
  });

  /** The user's own answer to a proposed replacement or emptying of the cart. Not an agent tool. */
  router.post("/conversations/:id/cart-proposals/:proposalId", limits.other, async (req, res) => {
    const conversationId = id(req.params.id);
    const proposalId = id(req.params.proposalId);
    const { decision } = proposalSchema.parse(req.body);
    res.json(await decideProposal(shop, res.locals.userId, conversationId, proposalId, decision));
  });

  /**
   * An unanswered cart change ends in two steps: the user is shown the cart, then confirms that
   * one. Any change in between means looking again.
   */
  router.post("/conversations/:id/cart-operations/:operationId/review", limits.other, async (req, res) => {
    const conversationId = id(req.params.id);
    const operationId = id(req.params.operationId);
    reviewSchema.parse(req.body);
    res.json(await reviewCartOp(shop, res.locals.userId, conversationId, operationId));
  });

  router.post("/conversations/:id/cart-operations/:operationId/reconcile", limits.other, async (req, res) => {
    const conversationId = id(req.params.id);
    const operationId = id(req.params.operationId);
    const { challenge } = reconcileSchema.parse(req.body);
    res.json(await reconcileCartOp(shop, res.locals.userId, conversationId, operationId, challenge));
  });

  /** The user accepts that named requirements the shop cannot filter for will not be enforced. */
  router.post("/conversations/:id/restrictions/acknowledge", limits.other, async (req, res) => {
    const conversationId = id(req.params.id);
    const { unsupported } = acknowledgeSchema.parse(req.body);
    await readConversation(shop.db, res.locals.userId, conversationId);
    const settings = await acceptUnsupported(shop.db, res.locals.userId, unsupported);
    res.json({ settings: settingsView(settings) });
  });

  return router;
}
