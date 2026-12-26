/**
 * A placement whose answer never arrived. Only what recovery needs is kept (the single-use
 * confirmation, who it was for, and when it was sent) and only for this tab. It never expires by the
 * clock: only a definite answer from the server clears it, and nothing here ever places an order by itself.
 *
 * Records are kept per account. Another account's record is never read, removed or overwritten.
 */
const KEY = "twiggy.pendingPlacement";

export interface Pending {
  confirmationId: string;
  /** Who was signed in, so another person on the same tab never sees it. */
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

function readAll(): Pending[] {
  try {
    const raw = store()?.getItem(KEY);
    if (!raw) return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.flatMap((item): Pending[] => {
      const r = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
      return typeof r.confirmationId === "string" && r.confirmationId.length > 0 && r.confirmationId.length <= 64 && typeof r.owner === "string" && r.owner.length > 0 && typeof r.sentAt === "number"
        ? [{ confirmationId: r.confirmationId, owner: r.owner, sentAt: r.sentAt }]
        : [];
    });
  } catch {
    return [];
  }
}

function writeAll(records: Pending[]) {
  try {
    if (records.length) store()?.setItem(KEY, JSON.stringify(records));
    else store()?.removeItem(KEY);
  } catch {
    // Storage may be full or blocked; recovery then works until the page is reloaded.
  }
}

/**
 * Adds a record. An owner may have several unresolved confirmations: saving one never replaces another
 * (not this owner's, not anyone else's). Saving the same confirmation again only refreshes that record.
 */
export function savePending(value: Pending) {
  if (!value.owner || !value.confirmationId) return;
  writeAll([...readAll().filter((r) => !(r.owner === value.owner && r.confirmationId === value.confirmationId)), value]);
}

/**
 * Removes the stored record only if it is still the one this answer is about (same confirmation, same
 * person). An answer that arrives late, after a newer placement was started, cannot erase the newer
 * record, and nobody else's record is touched.
 */
export function clearPendingFor(confirmationId: string, owner: string) {
  const all = readAll();
  const rest = all.filter((r) => !(r.confirmationId === confirmationId && r.owner === owner));
  if (rest.length !== all.length) writeAll(rest);
}

/** Every unresolved record of this account, oldest first. Other accounts' records are ignored and left in place. */
export function readAllPending(owner: string | null): Pending[] {
  if (!owner) return [];
  return readAll().filter((r) => r.owner === owner);
}

/** This account's oldest unresolved record, if any. */
export function readPending(owner: string | null): Pending | null {
  return readAllPending(owner)[0] ?? null;
}
