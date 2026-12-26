import { Fragment, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as api from "../api/account";
import type { Account } from "../api/account";
import { currentSession, endSession, type FromSession } from "../api/session";
import type { Route } from "../router";

export type AuthStatus = "checking" | "anonymous" | "authenticated" | "unreachable";

interface AuthValue {
  status: AuthStatus;
  account: Account | null;
  /** True after a signed-in request was refused as unauthenticated, until the visitor signs in again or dismisses it. */
  expired: boolean;
  dismissExpired: () => void;
  recheck: () => void;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  /**
   * Called by any screen whose request came back 401 while signed in. It must be given the failed request,
   * and only ends the session that request was sent under: a late 401 from an earlier sign-in is ignored.
   */
  sessionLost: (from: FromSession) => void;
  /** Where to go after signing in, when a screen sent the visitor here. */
  returnTo: React.RefObject<Route | null>;
}

const CHANNEL = "twiggy.auth";
const SIGNAL = { type: "auth-changed" } as const;

/** This tab's channel. A channel never hears its own messages, so a tab is only told about other tabs. */
let channel: BroadcastChannel | null = null;

/** Tells other tabs that someone signed in or out here. It carries no account, credential or session detail. */
function announce() {
  try {
    if (channel) channel.postMessage(SIGNAL);
    else window.localStorage.setItem(CHANNEL, String(Date.now()));
  } catch {
    // Other tabs then find out on their next request.
  }
}

const Context = createContext<AuthValue | null>(null);

export function useAuth(): AuthValue {
  const value = useContext(Context);
  if (!value) throw new Error("useAuth needs an AuthProvider");
  return value;
}

/**
 * Who is signed in, as the server says. It is held in memory only: the session itself is an HttpOnly
 * cookie this code cannot read, so a reload asks the server `GET /auth/me` again.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("checking");
  const [account, setAccount] = useState<Account | null>(null);
  const [expired, setExpired] = useState(false);
  const [attempt, setAttempt] = useState(0);
  /** Changes when another tab signs in or out, so everything that was loaded for the old identity is remounted. */
  const [epoch, setEpoch] = useState(0);
  const returnTo = useRef<Route | null>(null);
  const who = useRef<string | null>(null);
  /**
   * Identity generation. Every request that can set who is signed in (sign-in, sign-up, sign-out, GET /auth/me)
   * remembers the generation it started under and is discarded if it changed meanwhile: a sign-in or sign-out
   * begun here bumps it, and so does another tab's change. A late answer can therefore never restore an older identity.
   */
  const gen = useRef(0);
  const statusRef = useRef<AuthStatus>("checking");
  statusRef.current = status;
  /** A sign-in or sign-out that failed may have superseded an identity check; if nothing newer happened, ask again. */
  const failed = (g: number) => {
    if (g === gen.current && statusRef.current === "checking") setAttempt((n) => n + 1);
  };

  useEffect(() => {
    let current = true;
    const g = gen.current;
    setStatus("checking");
    api.getAccount().then(
      (next) => {
        if (!current || g !== gen.current) return;
        if (who.current !== next.email) endSession();
        who.current = next.email;
        setAccount(next);
        setStatus("authenticated");
      },
      (error: unknown) => {
        if (!current || g !== gen.current) return;
        endSession();
        who.current = null;
        setAccount(null);
        setStatus(error instanceof api.AccountError && error.kind === "unauthenticated" ? "anonymous" : "unreachable");
      },
    );
    return () => {
      current = false;
    };
  }, [attempt]);

  // Another tab signed in or out: what this tab believes about who is signed in is no longer trusted.
  useEffect(() => {
    const changed = () => {
      gen.current++; // every request begun under the old identity is now stale; this does not re-announce
      endSession();
      who.current = null;
      setAccount(null);
      setStatus("checking");
      setExpired(false);
      setEpoch((n) => n + 1);
      setAttempt((n) => n + 1); // asks the server who is signed in now (GET /auth/me)
    };
    const onStorage = (event: StorageEvent) => event.key === CHANNEL && changed();
    try {
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(CHANNEL);
        channel.onmessage = (event: MessageEvent) => {
          const data: unknown = event.data;
          if (typeof data === "object" && data !== null && (data as { type?: unknown }).type === SIGNAL.type) changed();
        };
      } else window.addEventListener("storage", onStorage);
    } catch {
      window.addEventListener("storage", onStorage);
    }
    return () => {
      channel?.close();
      channel = null;
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const start = useCallback((next: Account, g: number) => {
    if (g !== gen.current) return; // a newer identity was established while this request was out
    gen.current++;
    endSession();
    who.current = next.email;
    setAccount(next);
    setStatus("authenticated");
    setExpired(false);
    announce();
  }, []);

  const value = useMemo<AuthValue>(
    () => ({
      status,
      account,
      expired,
      dismissExpired: () => setExpired(false),
      recheck: () => setAttempt((n) => n + 1),
      signIn: async (email, password) => {
        const g = ++gen.current;
        try {
          start(await api.signIn(email, password), g);
        } catch (e) {
          failed(g);
          throw e;
        }
      },
      signUp: async (email, password) => {
        const g = ++gen.current;
        try {
          start(await api.signUp(email, password), g);
        } catch (e) {
          failed(g);
          throw e;
        }
      },
      signOut: async () => {
        // Only a server that confirms ends the session, so a failure leaves the visitor signed in, and told.
        const g = ++gen.current;
        try {
          await api.signOut();
        } catch (e) {
          failed(g);
          throw e;
        }
        if (g !== gen.current) return;
        gen.current++;
        endSession();
        who.current = null;
        setAccount(null);
        setStatus("anonymous");
        setExpired(false);
        announce();
      },
      sessionLost: (from) => {
        if (from.session !== currentSession()) return;
        endSession();
        who.current = null;
        setAccount(null);
        setStatus("anonymous");
        setExpired(true);
      },
      returnTo,
    }),
    [status, account, expired, start],
  );
  return <Context.Provider value={value}>
      <Fragment key={epoch}>{children}</Fragment>
    </Context.Provider>;
}
