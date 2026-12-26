/**
 * The assistant never removes, reduces or replaces what is in a cart. It stores what it would
 * write, the user is shown that, and only their own request to the chat API writes it: once, and
 * only if the cart is still the one the proposal was made for. The model has no tool for this.
 * The shop's own cart API and MCP tools are not affected.
 */
import type pg from "pg";
import { transaction, type Db } from "../db/pool.js";
import { AppError } from "../errors.js";
import { bumpCart, cartProblems, cartSnapshot, findRestaurant, loadLines, lockCart, restrictionsOf, tighten, totalOf, type Line } from "../services/cart.js";
import { deliveryPoint, effectiveLimits, loadProfile, rupees, type Commerce, type Dish } from "../services/policy.js";
import { onHold, readSafety } from "../services/safety.js";
import { MAX_LINE_QUANTITY } from "../validation.js";
import type { StatedRestrictions } from "./restrictions.js";
import type { Content, Part } from "./provider.js";
import { lockLease, unresolvedCartOp, type Lease } from "./store.js";

export const PROPOSAL_TTL_MS = 5 * 60_000;

/** One `add_to_cart` call the model made. */
export interface Requested {
  dishId: string;
  quantity?: number;
  setQuantity?: number;
  replaceCart?: boolean;
}

interface Item {
  dishId: string;
  quantity: number;
  /** What the user was shown for one. Absent only before the first rehearsal. */
  unitPricePaise?: number;
}

interface Plan {
  /** The whole cart as it would be afterwards. Empty to clear it. */
  items: Item[];
  restrictions: StatedRestrictions;
  totalPaise: number;
  /** The safety policy's stop count then: a later stop withdraws the proposal. */
  stops: number;
}

export interface Proposal {
  id: string;
  conversation_id: string;
  operation_id: string;
  cart_version: number;
  plan: Plan;
  preview: Record<string, unknown>;
  state: "PENDING" | "CONFIRMED" | "KEPT" | "SUPERSEDED" | "EXPIRED" | "FAILED";
  failure: string | null;
  expires_at: Date;
}

export function proposalView(proposal: Proposal) {
  return {
    proposalId: proposal.id,
    status: proposal.state,
    ...proposal.preview,
    expiresAt: proposal.expires_at,
    ...(proposal.failure ? { failure: proposal.failure } : {}),
  };
}

/**
 * The cart these calls would leave, if any of them takes something out of it: by removing or
 * reducing a line, or by switching restaurant. `added` are the dishes it would also raise.
 * Undefined when the calls only add.
 */
export async function destructive(db: Db, userId: string, calls: Requested[]) {
  const { rows: lines } = await db.query<{ dish_id: string; quantity: number; stale: boolean; restaurant_id: string }>(
    `SELECT i.dish_id, i.quantity, d.restaurant_id, d.restaurant_id IS DISTINCT FROM c.restaurant_id AS stale
       FROM cart_items i JOIN dishes d ON d.id = i.dish_id JOIN carts c ON c.user_id = i.user_id
      WHERE i.user_id = $1`,
    [userId],
  );
  if (!lines.length) return undefined;
  const { rows: dishes } = await db.query<{ id: string; restaurant_id: string }>(
    "SELECT id, restaurant_id FROM dishes WHERE id = ANY ($1)",
    [calls.map((call) => call.dishId)],
  );
  const restaurantOf = new Map(dishes.map((dish) => [dish.id, dish.restaurant_id]));
  const switching = calls.some(
    (call) =>
      call.replaceCart &&
      call.setQuantity !== 0 &&
      restaurantOf.has(call.dishId) &&
      lines.some((line) => line.stale || line.restaurant_id !== restaurantOf.get(call.dishId)),
  );

  const held = new Map(lines.map((line) => [line.dish_id, line.quantity]));
  const after = new Map<string, number>(switching ? [] : held);
  let takes = switching;
  for (const { dishId, quantity, setQuantity } of calls) {
    const had = after.get(dishId) ?? 0;
    const next = setQuantity ?? had + quantity!;
    if (next < had) takes = true;
    if (next) after.set(dishId, next);
    else after.delete(dishId);
  }
  if (!takes) return undefined;
  const items: Item[] = [...after].map(([dishId, quantity]) => ({ dishId, quantity }));
  return { items, added: items.filter((item) => item.quantity > (held.get(item.dishId) ?? 0)) };
}

/**
 * Writes the planned cart. One that adds anything passes every rule an ordinary addition has to;
 * one that only removes or reduces is always allowed, as it is in the shop.
 */
async function write(shop: Commerce, client: pg.PoolClient, userId: string, plan: Plan) {
  const policy = await readSafety(client, userId);
  if (policy.stops !== plan.stops) throw new AppError(409, "CART_CHANGES_STOPPED");
  const before = await cartSnapshot(shop, client, userId);
  const held = new Map((await loadLines(client, userId)).map((line) => [line.id, line.quantity]));
  const adds = plan.items.some((item) => item.quantity > (held.get(item.dishId) ?? 0));
  let restaurantId: string | null = null;
  let totalPaise = 0;
  const prices = new Map<string, number>();
  if (plan.items.length) {
    if (adds && onHold(policy)) throw new AppError(409, "RESTRICTION_UNRESOLVED");
    const restrictions = Object.keys(plan.restrictions).length ? plan.restrictions : undefined;
    const cart = await tighten(client, userId, await lockCart(client, userId), restrictions);
    const profile = await loadProfile(client, userId, true);
    const { rows } = await client.query<Dish>("SELECT * FROM dishes WHERE id = ANY ($1)", [
      plan.items.map((item) => item.dishId),
    ]);
    const lines: Line[] = plan.items.map(({ dishId, quantity }) => {
      const dish = rows.find((row) => row.id === dishId);
      if (!dish) throw new AppError(404, "NOT_FOUND");
      prices.set(dishId, dish.price_paise);
      if (quantity > MAX_LINE_QUANTITY) throw new AppError(422, "INVALID_QUANTITY", { max: MAX_LINE_QUANTITY });
      return { ...dish, quantity };
    });
    restaurantId = adds ? lines[0]!.restaurant_id : cart.restaurant_id;
    if (adds) {
      if (lines.some((line) => line.restaurant_id !== restaurantId)) throw new AppError(409, "DIFFERENT_RESTAURANT");
      const limits = effectiveLimits(profile, restrictionsOf(cart));
      const restaurant = await findRestaurant(client, lines[0]!.restaurant_id);
      const home = await deliveryPoint(client, profile);
      const problem = cartProblems(profile, limits, restaurant, home, lines)[0];
      if (problem) throw new AppError(problem.code === "PROFILE_INCOMPLETE" ? 422 : 409, problem.code, problem.details);
    }
    totalPaise = totalOf(lines);
  }
  await client.query("DELETE FROM cart_items WHERE user_id = $1", [userId]);
  for (const { dishId, quantity } of plan.items) {
    await client.query("INSERT INTO cart_items (user_id, dish_id, quantity) VALUES ($1, $2, $3)", [userId, dishId, quantity]);
  }
  await client.query("UPDATE carts SET restaurant_id = $2 WHERE user_id = $1", [userId, restaurantId]);
  await bumpCart(client, userId);
  const after = await cartSnapshot(shop, client, userId);
  return { before, after, totalPaise, prices };
}

/** Tries the plan and undoes it, so that only what could be carried out is offered. */
async function rehearse(shop: Commerce, userId: string, plan: Plan) {
  const undo = new Error("rehearsal");
  let result: Awaited<ReturnType<typeof write>> | undefined;
  try {
    await transaction(shop.db, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock_shared(724002)");
      result = await write(shop, client, userId, plan);
      throw undo;
    });
  } catch (error) {
    if (error !== undo) throw error;
  }
  return result!;
}

const shown = ({ view }: Awaited<ReturnType<typeof cartSnapshot>>) => ({
  restaurant: view.restaurant ? { id: view.restaurant.id, name: view.restaurant.name } : null,
  items: view.items,
  total: view.total,
});

/**
 * Stores a proposal in place of any earlier one. Undefined when the turn has lost its lease;
 * throws the shop's refusal when the cart could not be written as asked.
 */
export async function propose(
  shop: Commerce,
  userId: string,
  lease: Lease,
  operationId: string,
  input: { items: Item[]; restrictions: StatedRestrictions; stops: number },
): Promise<Proposal | undefined> {
  const plan: Plan = { ...input, totalPaise: 0 };
  const { before, after, totalPaise, prices } = await rehearse(shop, userId, plan);
  const items = plan.items.map((item) => ({ ...item, unitPricePaise: prices.get(item.dishId)! }));
  const survives = before.view.items.some((line) => items.some((item) => item.dishId === line.dishId));
  const kind = !items.length ? "clear" : survives ? "update" : "replace";
  const preview = { kind, ...shown(after), total: rupees(totalPaise), current: shown(before) };
  return transaction(shop.db, async (client) => {
    if (!(await lockLease(client, lease))) return undefined;
    await client.query(SUPERSEDE, [userId]);
    const { rows } = await client.query<Proposal>(
      `INSERT INTO agent_cart_proposals (conversation_id, user_id, operation_id, cart_version, plan, preview, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        lease.conversationId,
        userId,
        operationId,
        before.version,
        JSON.stringify({ ...plan, items, totalPaise }),
        JSON.stringify(preview),
        new Date(shop.now().getTime() + PROPOSAL_TTL_MS),
      ],
    );
    return rows[0]!;
  });
}

const SUPERSEDE = `UPDATE agent_cart_proposals SET state = 'SUPERSEDED', updated_at = now()
  WHERE user_id = $1 AND state = 'PENDING'`;

/** Every new chat message withdraws an earlier proposal: intent has to be current. */
export async function supersedeProposals(db: Db, userId: string) {
  await db.query(SUPERSEDE, [userId]);
}

/** Whether a change proposed for this operation was left unconfirmed. */
export async function leftUnconfirmed(db: Db, userId: string, operationId: string) {
  const { rows } = await db.query<{ state: string }>(
    `SELECT state FROM agent_cart_proposals WHERE user_id = $1 AND operation_id = $2 ORDER BY created_at DESC LIMIT 1`,
    [userId, operationId],
  );
  return rows.length > 0 && rows[0]!.state !== "CONFIRMED";
}

/**
 * Closes a pending proposal that can no longer be confirmed, so that it is not offered again. The
 * states and codes are those a confirmation would give it, which still makes its own checks.
 */
async function closeUnusable(db: Db, userId: string, now: Date) {
  await db.query(
    `UPDATE agent_cart_proposals p
        SET state = CASE WHEN p.expires_at <= $2 THEN 'EXPIRED' ELSE 'FAILED' END,
            failure = CASE WHEN p.expires_at <= $2 THEN 'PROPOSAL_EXPIRED' ELSE 'CART_CHANGED' END,
            updated_at = now()
       FROM carts c
      WHERE c.user_id = p.user_id AND p.user_id = $1 AND p.state = 'PENDING'
        AND (p.expires_at <= $2 OR c.version <> p.cart_version)`,
    [userId, now],
  );
}

/** The conversation's proposals, after closing any that has gone stale. One read, so they agree. */
export async function conversationProposals(db: Db, userId: string, conversationId: string, now: Date) {
  await closeUnusable(db, userId, now);
  const { rows } = await db.query<Proposal>(
    "SELECT * FROM agent_cart_proposals WHERE conversation_id = $1 AND user_id = $2",
    [conversationId, userId],
  );
  return rows;
}

/** The proposal the user can still confirm. */
export const actionable = (proposals: Proposal[]) => proposals.find((proposal) => proposal.state === "PENDING");

/** A stored reply that asks the user to decide on a proposal. `ask` is that part of its text. */
export type MarkedPart = Part & {
  proposal?: { id: string; ask: string };
  /** The dishes a reply listed, as the catalog gave them then. They are shown as cards under that reply. */
  suggest?: { dishId: string; name: string; price: number; rating: number | null; vegType: string | null; restaurantId: string | null; restaurantName: string }[];
};

/** The model provider takes no fields of ours. */
export const withoutMarkers = (contents: Content[]): Content[] =>
  contents.map((content) => ({
    ...content,
    parts: content.parts?.map(({ proposal: _, suggest: __, ...part }: MarkedPart) => part),
  }));

const NOT_APPLIED = "The proposed removal has not been applied.";

/** What became of a proposal, in place of the instructions for deciding on it. */
export function resolution(proposal: Pick<Proposal, "state" | "failure"> | undefined) {
  switch (proposal?.state) {
    case "CONFIRMED":
      return "You confirmed the proposed cart change, and it was applied.";
    case "KEPT":
      return `${NOT_APPLIED} You chose to keep your cart.`;
    case "EXPIRED":
      return `${NOT_APPLIED} The proposal expired; ask again if you still want it.`;
    case "FAILED":
      return proposal.failure === "CART_CHANGED"
        ? `${NOT_APPLIED} Your cart changed after it was proposed, so it can no longer be confirmed; ask again if you still want it.`
        : `${NOT_APPLIED} It could not be confirmed (${proposal.failure}); ask again if you still want it.`;
    default:
      return `${NOT_APPLIED} The proposal was withdrawn; ask again if you still want it.`;
  }
}

/** A stored part as the history shows it now. The stored turn itself is left as it was. */
export function shownText({ text = "", proposal: mark }: MarkedPart, proposals: Proposal[]) {
  if (!mark) return text;
  const proposal = proposals.find((candidate) => candidate.id === mark.id);
  return proposal?.state === "PENDING" ? text : text.replace(mark.ask, () => resolution(proposal));
}

/** The user's answer. Refusals are returned from the transaction, so that the proposal stays used. */
export async function decideProposal(
  shop: Commerce,
  userId: string,
  conversationId: string,
  id: string,
  decision: "confirm" | "keep",
) {
  type Outcome = { refusal?: AppError; proposal?: Proposal; cart?: Awaited<ReturnType<typeof cartSnapshot>>["view"] };
  const outcome = await transaction(shop.db, async (client): Promise<Outcome> => {
    // The same locks, in the same order, as any cart change.
    await client.query("SELECT pg_advisory_xact_lock_shared(724002)");
    const { version } = await cartSnapshot(shop, client, userId);
    const { rows } = await client.query<Proposal>(
      "SELECT * FROM agent_cart_proposals WHERE id = $1 AND conversation_id = $2 AND user_id = $3 FOR UPDATE",
      [id, conversationId, userId],
    );
    const proposal = rows[0];
    if (!proposal) throw new AppError(404, "NOT_FOUND");
    if (proposal.state !== "PENDING") throw new AppError(409, "PROPOSAL_NOT_PENDING", { status: proposal.state });

    const close = async (state: Proposal["state"], failure: string | null = null) => {
      const closed = await client.query<Proposal>(
        "UPDATE agent_cart_proposals SET state = $2, failure = $3, updated_at = now() WHERE id = $1 RETURNING *",
        [id, state, failure],
      );
      return closed.rows[0]!;
    };
    const refuse = async (state: "EXPIRED" | "FAILED", error: AppError) => {
      await close(state, error.code);
      return { refusal: error };
    };

    if (decision === "keep") return { proposal: await close("KEPT") };
    if (proposal.expires_at <= shop.now()) return refuse("EXPIRED", new AppError(409, "PROPOSAL_EXPIRED"));
    if (version !== proposal.cart_version) return refuse("FAILED", new AppError(409, "CART_CHANGED"));
    // Not used up: it can be confirmed once the earlier change has been checked.
    if (await unresolvedCartOp(client, userId)) throw new AppError(409, "CHECK_CART_FIRST");

    await client.query("SAVEPOINT proposal");
    let written;
    try {
      written = await write(shop, client, userId, proposal.plan);
      // Line by line: changes that cancel out in the total are still changes.
      const { items, totalPaise } = proposal.plan;
      if (written.totalPaise !== totalPaise || items.some((item) => written!.prices.get(item.dishId) !== item.unitPricePaise)) {
        throw new AppError(409, "PRICE_CHANGED");
      }
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      await client.query("ROLLBACK TO SAVEPOINT proposal");
      return refuse("FAILED", error);
    }
    await client.query(
      `UPDATE agent_approvals SET state = 'SUPERSEDED', updated_at = now()
        WHERE user_id = $1 AND state IN ('PENDING', 'AWAITING_SECOND')`,
      [userId],
    );
    // The request that proposed this is now carried out, so sending it again changes nothing.
    const was = written.before.view.items;
    const now = written.after.view.items;
    const changes = [
      ...was.filter((line) => !now.some((item) => item.dishId === line.dishId)).map((line) => ({ ...line, quantity: 0 })),
      ...now.filter((item) => !was.some((line) => line.dishId === item.dishId && line.quantity === item.quantity)),
    ].map(({ dishId, name, quantity }) => ({ dishId, name, setQuantity: quantity }));
    await client.query(
      `UPDATE agent_operations SET state = 'APPLIED', changes = changes || $3::jsonb
        WHERE user_id = $1 AND operation_id = $2`,
      [userId, proposal.operation_id, JSON.stringify(changes)],
    );
    return { proposal: await close("CONFIRMED"), cart: written.after.view };
  });
  if (outcome.refusal) throw outcome.refusal;
  return { proposal: proposalView(outcome.proposal!), ...(outcome.cart ? { cart: outcome.cart } : {}) };
}
