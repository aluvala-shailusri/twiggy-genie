/**
 * Cancellations whose outcome is not known. A cancellation the server may or may not have committed
 * must survive the page being left or reloaded, or the person is shown a plain "cancellable" order for
 * a request that may still complete. Only what is needed is kept (which order, for whom, when), only for
 * this tab, and nothing here ever sends a cancellation: the order page re-reads the order from the
 * server and only an authoritative status ends the doubt.
 *
 * A record is bound to the signed-in account and the exact order, so another account on the same tab
 * never sees it (and never removes it). It survives an expired session or a sign-out, since the request
 * may still commit; it ends only when the server's state settles it, never by the clock and never by making room for newer records.
 */
import { isOrderId } from "../api/orders";

const KEY = "twiggy.uncertainCancellations";

export interface Uncertain {
  orderId: string;
  /** The account that was signed in when the cancellation was sent. */
  owner: string;
  sentAt: number;
}

const store = (): Storage | null => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

function readAll(): Uncertain[] {
  try {
    const raw = store()?.getItem(KEY);
    if (!raw) return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.flatMap((item): Uncertain[] => {
      const r = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
      return isOrderId(r.orderId) && typeof r.owner === "string" && r.owner.length > 0 && r.owner.length <= 254 && typeof r.sentAt === "number"
        ? [{ orderId: r.orderId, owner: r.owner, sentAt: r.sentAt }]
        : [];
    });
  } catch {
    return [];
  }
}

function writeAll(records: Uncertain[]) {
  try {
    if (records.length) store()?.setItem(KEY, JSON.stringify(records));
    else store()?.removeItem(KEY);
  } catch {
    // Storage may be full or blocked; the doubt then lasts until the page is reloaded.
  }
}

const same = (a: { orderId: string; owner: string }, owner: string, orderId: string) => a.owner === owner && a.orderId.toLowerCase() === orderId.toLowerCase();

/** Written before a cancellation is sent, so a reload while it is in flight cannot lose it. */
export function markUncertain(owner: string, orderId: string) {
  if (!owner || !isOrderId(orderId)) return;
  writeAll([...readAll().filter((r) => !same(r, owner, orderId)), { orderId, owner, sentAt: Date.now() }]);
}

/** Removes this account's record for this order and nobody else's. */
export function clearUncertain(owner: string, orderId: string) {
  const all = readAll();
  const rest = all.filter((r) => !same(r, owner, orderId));
  if (rest.length !== all.length || store()?.getItem(KEY)) writeAll(rest);
}

export const isUncertain = (owner: string | null, orderId: string): boolean => !!owner && readAll().some((r) => same(r, owner, orderId));
