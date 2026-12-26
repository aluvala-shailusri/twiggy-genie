import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import * as api from "../api/chat";
import { HttpError } from "../api/http";
import { useAuth } from "../auth/AuthContext";
import { useCart } from "../cart/CartContext";
import { GENIE_DRAFT_KEY } from "../components/Hero";
import { LiveCartRail } from "../cart/LiveCartRail";
import { NEW_CHAT_EVENT, NEW_CHAT_KEY } from "./newChat";
import { toolLabel } from "./toolLabels";
import { SetupPrompt } from "../profile/SetupPrompt";
import { SuggestionCards } from "./Suggestions";
import { groupTools } from "./toolLabels";
import { ApprovalCard, CancellationCard, ProposalCard, ReconciliationCard, reviewErrorText } from "./Cards";

interface Line {
  key: string;
  role: "user" | "assistant";
  text: string;
  suggestions?: api.Suggestion[];
}
interface Tool {
  key: number;
  tool: string;
  state: "running" | "ok" | "failed";
  empty?: boolean;
}
type Phase = "idle" | "sending" | "interrupted";

const CART_TOOLS = new Set(["add_to_cart", "preview_order", "place_order", "cancel_order"]);
const EXAMPLES = ["Find a spicy vegetarian dinner under ₹400", "What’s good for a quick lunch near me?", "Show me what’s in my cart", "Where is my last order?"];

const ERRORS: Record<string, string> = {
  TURN_IN_PROGRESS: "Genie is still working on your previous message. Give it a moment, then check the conversation.",
  DUPLICATE_MESSAGE: "That message was already received.",
  OPERATION_CONFLICT: "That request was already handled differently.",
  RATE_LIMIT_EXCEEDED: "You’re sending messages too quickly. Wait a moment and try again.",
  AGENT_NOT_CONFIGURED: "Genie isn’t available right now.",
  PERSISTENCE_FAILED: "Genie answered, but the conversation couldn’t be saved. Check the conversation before continuing.",
  CONVERSATION_SUPERSEDED: "This conversation changed elsewhere. Check the conversation.",
  PROVIDER_QUOTA: "Genie has hit its usage limit right now. Wait a minute and try again.",
  PROVIDER_AUTH: "Genie can’t sign in to its AI service. This needs fixing on our side.",
  MODEL_UNAVAILABLE: "Genie’s AI model isn’t available right now. This needs fixing on our side.",
  PROVIDER_TIMEOUT: "Genie’s AI service took too long to answer. Try again in a moment.",
  PROVIDER_BUSY: "Genie's AI service is temporarily busy. Your request couldn't be completed. Any actions already completed have been retained. Please check your cart before trying again.",
  PROVIDER_ERROR: "Genie’s AI service had a problem. Try again in a moment.",
  TURN_TIMEOUT: "Genie ran out of time on that message. Check the conversation, then try again.",
};
export const errorText = (code: string | null) => (code && ERRORS[code]) || "Something went wrong with Genie. Nothing was assumed to have happened; check the conversation.";

const decisionError = (error: unknown) => {
  const e = error instanceof HttpError ? error : null;
  if (e?.network) return "We couldn’t reach the server, so we don’t know the result. Checking your conversation now.";
  if (e?.rateLimited) return "Too many requests. Wait a moment and try again.";
  if (e?.code === "APPROVAL_EXPIRED" || e?.code === "PROPOSAL_EXPIRED") return "That expired before it was decided. Nothing changed.";
  if (e?.code === "CART_CHANGED" || e?.code === "PRICE_CHANGED") return "Your cart or its prices changed, so this was not applied. Ask Genie again.";
  if (e?.code === "APPROVAL_IN_PROGRESS") return "This order is already being placed. Check again in a moment.";
  if (e?.code === "CHECK_CART_FIRST") return "Review your cart first, then try again.";
  return "That couldn’t be completed. Nothing was assumed to have happened; the card shows the server’s current state.";
};

export function ChatPage() {
  const auth = useAuth();
  const cart = useCart();
  const [history, setHistory] = useState<{ status: "loading" | "ready" | "error"; items: api.Summary[]; next: string | null; more: boolean }>({ status: "loading", items: [], next: null, more: false });
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [tools, setTools] = useState<Tool[]>([]);
  const [approval, setApproval] = useState<api.Approval | null>(null);
  const [proposal, setProposal] = useState<api.Proposal | null>(null);
  const [cancellation, setCancellation] = useState<api.Cancellation | null>(null);
  const [reconcile, setReconcile] = useState<api.Reconciliation | null>(null);
  const [review, setReview] = useState<api.CartReview | null>(null);
  /** The operation whose reconciliation the server confirmed; never shown once another operation is unresolved. */
  const [reconciled, setReconciled] = useState<string | null>(null);
  /** The selected conversation could not be opened, so it is not safe to send to. */
  const [failed, setFailed] = useState(false);
  const [restricted, setRestricted] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<"approval" | "proposal" | "cancellation" | "reconcile" | null>(null);
  const [cardError, setCardError] = useState({ approval: "", proposal: "", cancellation: "", reconcile: "" });
  const [drawer, setDrawer] = useState(false);

  /** Changes whenever the open conversation changes or the page goes away; late answers for an older one are dropped. */
  const view = useRef(0);
  const stream = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const counter = useRef(0);
  const input = useRef<HTMLTextAreaElement>(null);
  /** The conversation the user has chosen, ready or not. Every outgoing request reads this, never a captured render. */
  const selected = useRef<string | null>(null);
  /** True from the moment another conversation is chosen until the server has shown it. */
  const navigating = useRef(false);

  const lost = useCallback((error: unknown) => {
    if (error instanceof HttpError && error.unauthenticated) {
      auth.sessionLost(error);
      return true;
    }
    return false;
    // `auth` changes with its own state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const REVIEW_CODES = ["REVIEW_EXPIRED", "CART_CHANGED", "REVIEW_CHALLENGE_MISMATCH", "NOTHING_TO_RECONCILE"];

  const show = (c: api.Conversation) => {
    selected.current = c.conversationId;
    setConversationId(c.conversationId);
    setReview(null);
    setLines(c.messages.map((m, i) => ({ key: `h${i}`, role: m.role, text: m.text, ...(m.suggestions ? { suggestions: m.suggestions } : {}) })));
    setApproval(c.approval);
    setProposal(c.proposal);
    setCancellation(c.cancellation);
    setReconcile(c.reconciliation);
    if (c.reconciliation) setReconciled(null);
  };

  const clearTurn = () => {
    setTools([]);
    setNotice("");
    setRestricted(false);
    setCardError({ approval: "", proposal: "", cancellation: "", reconcile: "" });
    setReview(null);
    setReconciled(null);
    setBusy(null);
    setPhase("idle");
  };

  const loadHistory = useCallback(async (): Promise<api.Summary[] | null> => {
    try {
      const page = await api.listConversations();
      setHistory({ status: "ready", items: page.conversations, next: page.nextCursor, more: false });
      return page.conversations;
    } catch (error) {
      if (!lost(error)) setHistory((h) => ({ ...h, status: "error" }));
      return null;
    }
  }, [lost]);

  /** Opens a conversation from the server. Anything still arriving for the previous one is ignored. */
  const open = useCallback(
    async (id: string) => {
      const mine = ++view.current;
      stream.current?.abort();
      clearTurn();
      // Nothing of the previous conversation stays on screen, so none of its cards can be answered under this one.
      navigating.current = true;
      selected.current = id;
      setConversationId(id);
      setLines([]);
      setApproval(null);
      setProposal(null);
      setCancellation(null);
      setReconcile(null);
      setRestricted(false);
      setFailed(false);
      setLoading(true);
      setDrawer(false);
      try {
        const c = await api.getConversation(id);
        if (mine === view.current) {
          show(c);
          navigating.current = false;
        }
      } catch (error) {
        if (mine !== view.current || lost(error)) return;
        setFailed(true);
        setNotice("That conversation couldn’t be opened. Choose it again, or start a new chat.");
      } finally {
        if (mine === view.current) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lost],
  );

  // Resume the newest conversation on arrival, so a decision still waiting for the user is in front of them.
  useEffect(() => {
    let current = true;
    const started = view.current;
    void loadHistory().then((items) => {
      // Not if the user has already chosen something else, or started typing to a new chat.
      if (current && view.current === started && items?.[0]) void open(items[0].conversationId);
    });
    return () => {
      current = false;
      view.current++;
      stream.current?.abort();
    };
  }, [loadHistory, open]);

  useEffect(() => {
    bottom.current?.scrollIntoView?.({ block: "end" });
  }, [lines, tools, approval, proposal, cancellation]);

  const newChat = () => {
    view.current++;
    stream.current?.abort();
    clearTurn();
    // The load being waited for is stale now; nothing is left to wait for.
    navigating.current = false;
    selected.current = null;
    setLoading(false);
    setFailed(false);
    setConversationId(null);
    setLines([]);
    setApproval(null);
    setProposal(null);
    setCancellation(null);
    setReconcile(null);
    setDrawer(false);
    input.current?.focus();
  };

  /** Looks at what the server holds, which is the only authority on what happened. */
  const refresh = async (id: string) => {
    const mine = view.current;
    try {
      const c = await api.getConversation(id);
      if (mine === view.current) show(c);
      return true;
    } catch (error) {
      if (mine === view.current) lost(error);
      return false;
    }
  };

  const send = async (text: string) => {
    const message = text.trim();
    // Not while a conversation is still being opened: the message would go to whichever one was open before.
    if (!message || phase === "sending" || busy || navigating.current || failed) return;
    const mine = ++view.current;
    stream.current?.abort();
    const controller = new AbortController();
    stream.current = controller;
    const live = () => mine === view.current;
    setDraft("");
    setNotice("");
    setTools([]);
    setPhase("sending");
    const id0 = counter.current++;
    setLines((l) => [...l, { key: `u${id0}`, role: "user", text: message }]);
    try {
      let id = selected.current;
      if (!id) {
        id = await api.createConversation();
        if (!live()) return;
        selected.current = id;
        setConversationId(id);
      }
      let reply = "";
      let listed: api.Suggestion[] = [];
      let toolNo = 0;
      const end = await api.sendMessage(
        id,
        { messageId: crypto.randomUUID(), message },
        (event) => {
          if (!live()) return;
          switch (event.type) {
            case "tool_start":
              setTools((t) => [...t, { key: toolNo++, tool: event.tool, state: "running" }]);
              break;
            case "tool_result":
              // The cart changes as Genie works, so the Live Cart follows each cart step, not only the end of the turn.
              if (CART_TOOLS.has(event.tool)) void cart.reload();
              setTools((t) => {
                const i = t.findIndex((x) => x.tool === event.tool && x.state === "running");
                return i < 0 ? t : t.map((x, j) => (j === i ? { ...x, state: event.ok ? "ok" : "failed", empty: event.empty } : x));
              });
              break;
            case "suggestions":
              listed = event.items;
              break;
            case "message":
              reply += event.text;
              setLines((l) => {
                const last = l.at(-1);
                const withCards = listed.length ? { suggestions: listed } : {};
                return last?.key === "streaming" ? [...l.slice(0, -1), { ...last, text: reply, ...withCards }] : [...l, { key: "streaming", role: "assistant", text: reply, ...withCards }];
              });
              break;
            case "approval":
              setApproval(event.approval);
              break;
            case "proposal":
              setProposal(event.proposal);
              break;
            case "cancellation":
              setCancellation(event.cancellation);
              break;
            case "reconciliation":
              // A newly reported unresolved operation replaces any earlier success and any earlier review.
              setReconciled(null);
              setReview(null);
              setReconcile(event.reconciliation);
              break;
            case "restriction":
              setRestricted(true);
              break;
          }
        },
        controller.signal,
      );
      if (!live()) return;
      if (end.kind === "refused") {
        if (lost(end.error)) return;
        setLines((l) => l.filter((x) => x.key !== `u${id0}`));
        setDraft(message);
        setNotice(end.error.rateLimited ? ERRORS.RATE_LIMIT_EXCEEDED! : errorText(end.error.code));
        setPhase("idle");
        return;
      }
      if (end.kind === "interrupted") {
        // The message may or may not have been processed. It is not sent again.
        setPhase("interrupted");
        void cart.reload();
        setNotice("The connection dropped before Genie finished. Your message was not sent again. Check the conversation to see what happened.");
        return;
      }
      if (end.kind === "error") setNotice(errorText(end.code));
      setPhase("idle");
      // What the server saved replaces what was streamed, and carries any decision still waiting.
      const ok = await refresh(id);
      if (!ok && live()) setNotice((n) => n || "Genie replied, but we couldn’t reload the conversation.");
      if (live()) {
        void loadHistory();
        void cart.reload();
      }
    } catch (error) {
      if (!live() || lost(error)) return;
      // Creating the conversation failed, so nothing was sent.
      setLines((l) => l.filter((x) => x.key !== `u${id0}`));
      setDraft(message);
      setNotice("We couldn’t start the conversation. Nothing was sent.");
      setPhase("idle");
    }
  };

  const checkConversation = async () => {
    const id = selected.current;
    if (!id || navigating.current) return;
    // Only the conversation and generation that asked may be changed by the answer.
    const mine = view.current;
    setNotice("Checking…");
    const ok = await refresh(id);
    if (mine !== view.current) return;
    setNotice(ok ? "" : "We still can’t reach the server.");
    if (ok) {
      setPhase("idle");
      void loadHistory();
    }
  };

  const decide = async <T,>(kind: "approval" | "proposal" | "cancellation" | "reconcile", run: () => Promise<T>, apply: (result: T) => void, describe: (error: HttpError | null) => string = (e) => decisionError(e)) => {
    if (!conversationId || busy) return;
    const mine = view.current;
    const id = conversationId;
    setBusy(kind);
    setCardError((e) => ({ ...e, [kind]: "" }));
    try {
      const result = await run();
      if (mine !== view.current) return;
      apply(result);
      void cart.reload();
      void loadHistory();
    } catch (error) {
      if (mine !== view.current || lost(error)) return;
      setCardError((e) => ({ ...e, [kind]: error instanceof HttpError && error.network ? decisionError(error) : describe(error instanceof HttpError ? error : null) }));
      // An answer that never arrived is looked up, never repeated.
      await refresh(id);
    } finally {
      if (mine === view.current) setBusy(null);
    }
  };

  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send(draft);
    }
  };

  // A question asked on the home page is sent once, as a new conversation, then forgotten.
  // Deferred so that a development remount cancels it instead of aborting the request.
  useEffect(() => {
    let question = "";
    try {
      question = sessionStorage.getItem(GENIE_DRAFT_KEY) ?? "";
    } catch {
      /* No storage, nothing waiting. */
    }
    if (!question) return;
    const timer = setTimeout(() => {
      try {
        sessionStorage.removeItem(GENIE_DRAFT_KEY);
      } catch {
        /* Sent anyway. */
      }
      void send(question);
    }, 0);
    return () => clearTimeout(timer);
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // "New conversation" in the sidebar, pressed here or on another page.
  const newChatRef = useRef(newChat);
  newChatRef.current = newChat;
  useEffect(() => {
    const start = () => {
      try {
        if (!sessionStorage.getItem(NEW_CHAT_KEY)) return;
        sessionStorage.removeItem(NEW_CHAT_KEY);
      } catch {
        return;
      }
      newChatRef.current();
    };
    window.addEventListener(NEW_CHAT_EVENT, start);
    // Arriving from another page: unless a home question is waiting, start fresh once the first load has settled.
    const timer = setTimeout(() => {
      try {
        if (sessionStorage.getItem(GENIE_DRAFT_KEY)) sessionStorage.removeItem(NEW_CHAT_KEY);
      } catch {
        /* Nothing to do without storage. */
      }
      start();
    }, 0);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(NEW_CHAT_EVENT, start);
    };
  }, []);

  const sending = phase === "sending";
  const empty = lines.length === 0 && !loading && !approval && !proposal && !cancellation;

  return (
    <div className="page chat">
      <div className="chat-setup">
        <SetupPrompt />
      </div>
      <aside className={`chat-history panel${drawer ? " is-open" : ""}`} aria-label="Conversations">
        <div className="chat-history-head">
          <h2>Conversations</h2>
          <button type="button" className="button small" onClick={newChat}>
            New chat
          </button>
        </div>
        {history.status === "loading" && <p className="meta" role="status">Loading…</p>}
        {history.status === "error" && (
          <p className="meta" role="alert">
            Couldn’t load your conversations. <button type="button" className="link-button" onClick={() => void loadHistory()}>Retry</button>
          </p>
        )}
        {history.status === "ready" && history.items.length === 0 && <p className="meta">No conversations yet.</p>}
        <ul>
          {history.items.map((item) => (
            <li key={item.conversationId}>
              <button type="button" aria-current={item.conversationId === conversationId ? "true" : undefined} onClick={() => void open(item.conversationId)}>
                {item.preview || "New conversation"}
              </button>
            </li>
          ))}
        </ul>
        {history.next && (
          <button
            type="button"
            className="link-button"
            disabled={history.more}
            onClick={async () => {
              const cursor = history.next!;
              setHistory((h) => ({ ...h, more: true }));
              try {
                const page = await api.listConversations(cursor);
                setHistory((h) => ({ ...h, items: [...h.items, ...page.conversations.filter((c) => !h.items.some((x) => x.conversationId === c.conversationId))], next: page.nextCursor, more: false }));
              } catch (error) {
                if (!lost(error)) setHistory((h) => ({ ...h, more: false }));
              }
            }}
          >
            Show older
          </button>
        )}
      </aside>

      <section className="chat-main" aria-label="Chat with Genie">
        <div className="chat-bar">
          <button type="button" className="button button-quiet small chat-toggle" aria-expanded={drawer} onClick={() => setDrawer((d) => !d)}>
            Conversations
          </button>
          <h1>Ask Genie</h1>
          <p className={`chat-status${sending ? " is-working" : ""}`} role="status">
            <span className="status-dot" aria-hidden="true" />
            {failed ? "This conversation couldn’t be opened" : loading ? "Loading your chat…" : sending ? "Genie is working…" : "Ready. Genie asks before it changes anything."}
          </p>
        </div>

        <div className="chat-log" role="log" aria-live="polite" aria-label="Messages" aria-busy={sending || loading}>
          {loading && <p className="meta" role="status">Opening conversation…</p>}
          {empty && (
            <div className="chat-empty">
              <h2>What are you hungry for?</h2>
              <p>Genie can find dishes, fill your cart and place orders, always asking you before it changes anything.</p>
            </div>
          )}
          {lines.map((l) => (
            <div key={l.key} className="chat-turn">
              <div className={`chat-msg ${l.role}`}>
                <span className="visually-hidden">{l.role === "user" ? "You: " : "Genie: "}</span>
                <p>{l.text}</p>
              </div>
              {l.suggestions && l.suggestions.length > 0 && <SuggestionCards items={l.suggestions} />}
            </div>
          ))}
          {tools.length > 0 && (
            <ul className="chat-tools" aria-label="Genie’s activity">
              {groupTools(tools).map((t) => (
                <li key={t.key} data-state={t.state}>
                  {toolLabel(t.tool)}
                  {t.count > 1 ? ` ×${t.count}` : ""}
                  {t.state === "running" ? "…" : t.state === "ok" ? (t.empty ? " — no matches" : " ✓") : " (didn’t work)"}
                </li>
              ))}
            </ul>
          )}
          {sending && !tools.some((t) => t.state === "running") && !lines.some((l) => l.key === "streaming") && <p className="meta chat-typing" role="status">Genie is thinking…</p>}

          {proposal && (
            <ProposalCard
              proposal={proposal}
              busy={busy === "proposal"}
              error={cardError.proposal}
              onDecide={(decision) => void decide("proposal", () => api.decideProposal(conversationId!, proposal.proposalId, decision), (r) => setProposal(r.proposal))}
            />
          )}
          {approval && (
            <ApprovalCard
              approval={approval}
              busy={busy === "approval"}
              error={cardError.approval}
              onDecide={(decision) => void decide("approval", () => api.decideApproval(conversationId!, approval, decision), (r) => setApproval(r.approval))}
            />
          )}
          {cancellation && (
            <CancellationCard
              cancellation={cancellation}
              busy={busy === "cancellation"}
              error={cardError.cancellation}
              onDecide={(decision) => void decide("cancellation", () => api.decideCancellation(conversationId!, cancellation, decision), (r) => setCancellation(r.cancellation))}
            />
          )}
          {(reconcile || reconciled) && (
            <ReconciliationCard
              review={review}
              done={!reconcile && reconciled !== null}
              busy={busy === "reconcile"}
              error={cardError.reconcile}
              onReview={() =>
                reconcile &&
                void decide("reconcile", () => api.reviewCartOperation(conversationId!, reconcile.operationId), (r) => setReview(r), (e) => reviewErrorText(e?.code, "We couldn’t load your cart for review. Nothing was changed."))
              }
              onConfirm={() =>
                reconcile &&
                review &&
                void decide(
                  "reconcile",
                  () => api.reconcileCartOperation(conversationId!, reconcile.operationId, review.challenge),
                  () => {
                    // Only now has the server said the uncertainty is settled.
                    setReconcile(null);
                    setReview(null);
                    setReconciled(reconcile.operationId);
                  },
                  (e) => {
                    // A definitive refusal consumed or voided the challenge: it can never be submitted again, whatever the refresh does.
                    // Anything else (network, 5xx) leaves the outcome unknown, so the review stays for the server's state to settle.
                    if (e && !e.network && (e.status === 409 || e.status === 410 || (e.code !== null && REVIEW_CODES.includes(e.code)))) setReview(null);
                    return reviewErrorText(e?.code, "That couldn’t be confirmed. The card shows the server’s current state.");
                  },
                )
              }
            />
          )}
          {restricted && (
            <p className="banner" role="status">
              Genie needs you to settle a food requirement before it can order. <a href="#/safety">Open food safety</a>
            </p>
          )}
          <div ref={bottom} />
        </div>

        {notice && (
          <p className="form-alert chat-notice" role="alert">
            {notice}
            {phase === "interrupted" && (
              <>
                {" "}
                <button type="button" className="link-button" onClick={() => void checkConversation()}>
                  Check conversation
                </button>
              </>
            )}
          </p>
        )}

        <ul className="chat-suggest" aria-label="Suggestions">
          {EXAMPLES.map((example) => (
            <li key={example}>
              <button type="button" className="chip" disabled={sending || loading || failed} onClick={() => void send(example)}>
                {example}
              </button>
            </li>
          ))}
        </ul>
        <form className="chat-composer" onSubmit={(e: FormEvent) => (e.preventDefault(), void send(draft))}>
          <label htmlFor="chat-input" className="visually-hidden">
            Message Genie
          </label>
          <textarea
            id="chat-input"
            ref={input}
            rows={1}
            maxLength={2000}
            value={draft}
            placeholder="Ask for a dish, a restaurant, or your order"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
          />
          <button type="submit" className="button" disabled={sending || loading || failed || !draft.trim()}>
            {sending ? "Sending…" : "Send"}
          </button>
        </form>
      </section>
      <LiveCartRail tools={tools} />
    </div>
  );
}
