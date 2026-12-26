import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as api from "../api/cart";
import { HttpError } from "../api/http";
import { useAuth } from "../auth/AuthContext";

export type CartState = { status: "idle" } | { status: "loading" } | { status: "ready"; cart: api.Cart } | { status: "error"; error: HttpError };

export interface PriceChange {
  name: string;
  from: number;
  to: number;
}

export type Outcome = { ok: true; cart: api.Cart } | { ok: false; error: HttpError };

interface CartValue {
  state: CartState;
  /** Total quantity in the cart, for the header. Null until the server has said. */
  count: number | null;
  /** Dish ids with a request in flight. Nothing shows as changed until the server has confirmed it. */
  busy: ReadonlySet<string>;
  clearing: boolean;
  /** Prices the server now reports differently from the last time this person saw them. */
  priceChanges: PriceChange[];
  dismissPriceChanges: () => void;
  reload: () => Promise<Outcome>;
  add: (dishId: string, replaceCart?: boolean) => Promise<Outcome>;
  setQuantity: (dishId: string, quantity: number) => Promise<Outcome>;
  remove: (dishId: string) => Promise<Outcome>;
  clear: () => Promise<{ ok: true } | { ok: false; error: HttpError }>;
}

const Context = createContext<CartValue | null>(null);

export function useCart(): CartValue {
  const value = useContext(Context);
  if (!value) throw new Error("useCart needs a CartProvider");
  return value;
}

const unitPrices = (cart: api.Cart) => new Map(cart.items.map((item) => [item.dishId, { name: item.name, price: item.unitPrice }]));

/**
 * The cart exactly as the server last reported it. Every change waits for the server's answer, and
 * what it answers replaces the cart wholesale; a refusal that suggests the cart moved on reloads it.
 */
export function CartProvider({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const signedIn = auth.status === "authenticated";
  const [state, setState] = useState<CartState>({ status: "idle" });
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [clearing, setClearing] = useState(false);
  const [priceChanges, setPriceChanges] = useState<PriceChange[]>([]);
  const seen = useRef(new Map<string, { name: string; price: number }>());
  const generation = useRef(0);

  /** Takes a server cart as the truth, and notes any price that differs from the one last shown. */
  const accept = useCallback((cart: api.Cart) => {
    const changes: PriceChange[] = [];
    for (const item of cart.items) {
      const before = seen.current.get(item.dishId);
      if (before && before.price !== item.unitPrice) changes.push({ name: item.name, from: before.price, to: item.unitPrice });
    }
    seen.current = unitPrices(cart);
    if (changes.length) setPriceChanges((list) => [...list, ...changes]);
    setState({ status: "ready", cart });
  }, []);

  const lost = useCallback(
    (error: HttpError) => {
      if (error.unauthenticated) auth.sessionLost(error);
    },
    [auth],
  );

  const reload = useCallback(async (): Promise<Outcome> => {
    const mine = generation.current;
    try {
      const cart = await api.getCart();
      if (mine === generation.current) accept(cart);
      return { ok: true, cart };
    } catch (raw) {
      const error = raw instanceof HttpError ? raw : new HttpError(0, null);
      if (mine === generation.current) {
        lost(error);
        setState((now) => (now.status === "ready" && !error.unauthenticated ? now : { status: "error", error }));
      }
      return { ok: false, error };
    }
  }, [accept, lost]);

  // Signed in: fetch. Signed out or session lost: forget everything about the user.
  useEffect(() => {
    generation.current += 1;
    seen.current = new Map();
    setPriceChanges([]);
    setBusy(new Set());
    setClearing(false);
    if (!signedIn) {
      setState({ status: "idle" });
      return;
    }
    setState({ status: "loading" });
    void reload();
  }, [signedIn, reload]);

  const run = useCallback(
    async (key: string, call: () => Promise<api.Cart>): Promise<Outcome> => {
      const mine = generation.current;
      setBusy((set) => new Set(set).add(key));
      try {
        const cart = await call();
        if (mine === generation.current) accept(cart);
        return { ok: true, cart };
      } catch (raw) {
        const error = raw instanceof HttpError ? raw : new HttpError(0, null);
        lost(error);
        // A refusal means the server judged against its own state, which may not be what is on screen.
        if (error.status === 409 || error.status === 404) void reload();
        return { ok: false, error };
      } finally {
        if (mine === generation.current) {
          setBusy((set) => {
            const next = new Set(set);
            next.delete(key);
            return next;
          });
        }
      }
    },
    [accept, lost, reload],
  );

  const value = useMemo<CartValue>(
    () => ({
      state,
      count: state.status === "ready" ? state.cart.items.reduce((sum, item) => sum + item.quantity, 0) : null,
      busy,
      clearing,
      priceChanges,
      dismissPriceChanges: () => setPriceChanges([]),
      reload,
      add: (dishId, replaceCart) => run(dishId, () => api.changeCart(dishId, { quantity: 1 }, replaceCart)),
      setQuantity: (dishId, quantity) => run(dishId, () => api.changeCart(dishId, { setQuantity: quantity })),
      remove: (dishId) => run(dishId, () => api.removeLine(dishId)),
      clear: async () => {
        const mine = generation.current;
        setClearing(true);
        try {
          await api.emptyCart();
          // Whatever the server holds now is what is shown, including any limits it kept.
          await reload();
          return { ok: true } as const;
        } catch (raw) {
          const error = raw instanceof HttpError ? raw : new HttpError(0, null);
          lost(error);
          return { ok: false, error } as const;
        } finally {
          if (mine === generation.current) setClearing(false);
        }
      },
    }),
    [state, busy, clearing, priceChanges, reload, run, lost],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
