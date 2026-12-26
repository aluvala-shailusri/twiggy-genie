/**
 * The user's food safety policy: one per user, whichever conversation or route asks. It is read and
 * changed only under the user's cart row lock, so a change to the cart, a preview or an order sees
 * either all of a policy change or none of it.
 */
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import type { z } from "zod";
import { transaction, type Db } from "../db/pool.js";
import { AppError } from "../errors.js";
import type { safetySettingsSchema } from "../validation.js";
import { bumpCart, lockCart } from "./cart.js";
import { strictestDiet, type Queryable } from "./policy.js";

export type SafetyDiet = "veg" | "jain" | "eggetarian";

export interface SafetyPolicy {
  version: number;
  diet: SafetyDiet | null;
  allergens: string[];
  confirmed: string[];
  unsupported: string[];
  waived: string[];
  unresolved: string[];
  otherLanguagesCovered: boolean;
  stops: number;
}

const EMPTY: SafetyPolicy = {
  version: 0,
  diet: null,
  allergens: [],
  confirmed: [],
  unsupported: [],
  waived: [],
  unresolved: [],
  otherLanguagesCovered: false,
  stops: 0,
};

export async function readSafety(db: Queryable, userId: string): Promise<SafetyPolicy> {
  const { rows } = await db.query<SafetyPolicy>(
    `SELECT version, diet, allergens, confirmed, unsupported, waived, unresolved,
            other_languages_covered AS "otherLanguagesCovered", stops
       FROM safety_policies WHERE user_id = $1`,
    [userId],
  );
  return rows[0] ?? EMPTY;
}

/** Whether nothing food-sensitive may happen until the user has resolved something. */
export const onHold = (policy: SafetyPolicy) => policy.unresolved.length + policy.unsupported.length > 0;

/** What the client is shown. */
export const settingsView = ({ confirmed: _, stops: __, ...settings }: SafetyPolicy) => settings;

async function store(client: pg.PoolClient, userId: string, policy: SafetyPolicy) {
  await client.query(
    `INSERT INTO safety_policies
       (user_id, version, diet, allergens, confirmed, unsupported, waived, unresolved, other_languages_covered, stops)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (user_id) DO UPDATE SET version = $2, diet = $3, allergens = $4, confirmed = $5, unsupported = $6,
       waived = $7, unresolved = $8, other_languages_covered = $9, stops = $10, updated_at = now()`,
    [
      userId,
      policy.version,
      policy.diet,
      policy.allergens,
      policy.confirmed,
      policy.unsupported,
      policy.waived,
      policy.unresolved,
      policy.otherLanguagesCovered,
      policy.stops,
    ],
  );
}

/**
 * Changes the policy. A change to what may be ordered gets a new version and, in the same
 * transaction, makes every earlier preview and approval card of the user stale.
 */
export async function changeSafety(
  db: Db,
  userId: string,
  change: (current: SafetyPolicy) => SafetyPolicy,
): Promise<SafetyPolicy> {
  return transaction(db, async (client) => {
    await lockCart(client, userId);
    const current = await readSafety(client, userId);
    const next = change(current);
    if (isDeepStrictEqual(next, current)) return current;
    const material = !isDeepStrictEqual({ ...next, stops: 0 }, { ...current, stops: 0 });
    const saved = { ...next, version: current.version + (material ? 1 : 0) };
    await store(client, userId, saved);
    if (material) {
      await bumpCart(client, userId);
      await client.query(
        `UPDATE agent_approvals SET state = 'SUPERSEDED', updated_at = now()
          WHERE user_id = $1 AND state IN ('PENDING', 'AWAITING_SECOND')`,
        [userId],
      );
    }
    return saved;
  });
}

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort();

/** What one chat message, or the assistant, says about requirements. */
export interface Statement {
  diet?: SafetyDiet;
  allergens?: string[];
  unsupported?: string[];
  unresolved?: string[];
  /** The message speaks of an allergy or intolerance. */
  allergy?: boolean;
  /** The message is not in a script the server reads. */
  unread?: boolean;
  stop?: boolean;
}

/** Adds what was stated. It only ever tightens. */
export function stated(current: SafetyPolicy, said: Statement): SafetyPolicy {
  const unresolved = new Set([...current.unresolved, ...(said.unresolved ?? [])]);
  // Reading can miss part of a sentence, so an allergy the user has not saved themselves is confirmed.
  const named = said.allergens ?? [];
  if (said.allergy && !(named.length && named.every((name) => current.confirmed.includes(name)))) {
    unresolved.add("allergy");
  }
  if (said.unread && !current.otherLanguagesCovered) unresolved.add("language");
  const diet = strictestDiet([current.diet, said.diet].filter((value) => value != null)) as SafetyDiet | null;
  return {
    ...current,
    diet,
    allergens: union(current.allergens, named),
    unsupported: union(current.unsupported, said.unsupported ?? []),
    // Saying it again asks again.
    waived: current.waived.filter((item) => !said.unsupported?.includes(item)),
    unresolved: [...unresolved].sort(),
    stops: current.stops + (said.stop ? 1 : 0),
  };
}

const sameList = (a: string[], b: string[]) => isDeepStrictEqual(union(a, []), union(b, []));

const DIET_STRICTNESS = ["jain", "veg", "eggetarian", null];

/**
 * The user's own structured settings. They replace what chat added, so anything taken away has to
 * be named, and they answer whatever could not be interpreted.
 */
export async function saveSettings(db: Db, userId: string, input: z.output<typeof safetySettingsSchema>) {
  return changeSafety(db, userId, (current) => {
    if (input.version !== current.version) {
      throw new AppError(409, "SAFETY_SETTINGS_CHANGED", { settings: settingsView(current) });
    }
    const removals = [
      ...(DIET_STRICTNESS.indexOf(input.diet) > DIET_STRICTNESS.indexOf(current.diet) ? ["diet"] : []),
      ...current.allergens.filter((name) => !input.allergens.includes(name as never)),
    ];
    if (!sameList(removals, input.confirmRemovals)) throw new AppError(409, "REMOVAL_NOT_CONFIRMED", { removals });
    if (!sameList(current.unsupported, input.acceptUnchecked)) {
      throw new AppError(409, "RESTRICTIONS_CHANGED", { unsupported: current.unsupported });
    }
    const allergens = union(input.allergens, []);
    return {
      ...current,
      diet: input.diet,
      allergens,
      confirmed: allergens,
      unsupported: [],
      waived: union(current.waived, current.unsupported),
      unresolved: [],
      otherLanguagesCovered: input.otherLanguagesCovered ?? current.otherLanguagesCovered,
    };
  });
}

/** The user accepts that exactly these named requirements will not be checked. */
export async function acceptUnsupported(db: Db, userId: string, items: string[]) {
  return changeSafety(db, userId, (current) => {
    if (!current.unsupported.length || !sameList(current.unsupported, items)) {
      throw new AppError(409, "RESTRICTIONS_CHANGED", { unsupported: current.unsupported });
    }
    return { ...current, unsupported: [], waived: union(current.waived, current.unsupported) };
  });
}
