import { useSyncExternalStore } from "react";

/**
 * The page is a static file with no server-side routes, so addresses live in the hash and a
 * reload or a shared link opens the right screen. The browser's own back button does the rest.
 */
export type Route =
  | { name: "home" }
  | { name: "menu"; id: string }
  | { name: "signin" }
  | { name: "signup" }
  | { name: "profile" }
  | { name: "cart" }
  | { name: "safety" }
  | { name: "checkout" }
  | { name: "orders" }
  | { name: "genie" }
  | { name: "order"; id: string };

export function parseRoute(hash: string): Route {
  if (hash === "#/signin") return { name: "signin" };
  if (hash === "#/signup") return { name: "signup" };
  if (hash === "#/profile") return { name: "profile" };
  if (hash === "#/cart") return { name: "cart" };
  if (hash === "#/safety") return { name: "safety" };
  if (hash === "#/checkout") return { name: "checkout" };
  if (hash === "#/orders") return { name: "orders" };
  if (hash === "#/genie") return { name: "genie" };
  const order = /^#\/orders\/([^/?#]+)\/?$/.exec(hash);
  if (order) {
    try {
      return { name: "order", id: decodeURIComponent(order[1]!) };
    } catch {
      return { name: "order", id: "" };
    }
  }
  const match = /^#\/restaurants\/([^/?#]+)\/?$/.exec(hash);
  if (!match) return { name: "home" };
  try {
    return { name: "menu", id: decodeURIComponent(match[1]!) };
  } catch {
    return { name: "menu", id: "" };
  }
}

export const menuHref = (id: string) => `#/restaurants/${encodeURIComponent(id)}`;

export const orderHref = (id: string) => `#/orders/${encodeURIComponent(id)}`;

export const routeHref = (route: Route): string =>
  route.name === "menu" ? menuHref(route.id) : route.name === "order" ? orderHref(route.id) : route.name === "home" ? "#/" : `#/${route.name}`;

const subscribe = (notify: () => void) => {
  window.addEventListener("hashchange", notify);
  return () => window.removeEventListener("hashchange", notify);
};

/** The hash itself is the snapshot, so React sees a stable value between changes. */
export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  return parseRoute(hash);
}

export const navigate = (route: Route) => {
  window.location.hash = routeHref(route);
};
