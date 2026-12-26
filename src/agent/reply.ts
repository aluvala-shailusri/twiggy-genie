/**
 * Everything the assistant says is written here, from the server's own records. The model's prose
 * is never shown or stored: it can only pick one of the sentences below.
 */
import type { Action, Change, OperationStatus } from "./operations.js";
import type { Proposal } from "./proposals.js";
import type { Approval, Cancellation, CartOp } from "./store.js";

/** What the model may ask the server to say, by answering with the code alone. */
export const PHRASES = {
  ASK_DISH: "Which dish would you like? Tell me its name, or its number in the list.",
  ASK_QUANTITY: "How many would you like?",
  ASK_RESTAURANT: "Which restaurant do you mean?",
  ASK_ORDER: "Which order do you mean?",
  ASK_CITY: "Which city should I search?",
  ASK_REPLACE_CART: "Your cart holds another restaurant's food. Should I discard it?",
  GREETING: "Hello. I can find food, change your cart and help you order, track or cancel.",
} as const;

const HELP =
  "I can search restaurants, show menus, change your cart, prepare an order for your approval, and track or cancel orders.";

interface ShownDish {
  id: string;
  name: string;
  price: number;
  rating?: number;
  vegType?: string;
}

interface ShownPlace {
  id?: string;
  name: string;
  rating?: number;
  dishes: ShownDish[];
}

/** How many matches a reply and its cards show. A shortlist, not a dump of everything found. */
export const SHORTLIST = 5;

export interface Suggestion {
  dishId: string;
  name: string;
  price: number;
  rating: number | null;
  vegType: string | null;
  restaurantId: string | null;
  restaurantName: string;
}

/** The dishes the user is shown, best match first, in the order the restaurants were ranked. */
export function shortlist(search: ShownPlace[]): (ShownDish & { restaurant: ShownPlace })[] {
  return search.flatMap((place) => place.dishes.slice(0, 3).map((dish) => ({ ...dish, restaurant: place }))).slice(0, SHORTLIST);
}

export const suggestionsOf = (search: ShownPlace[] | undefined): Suggestion[] =>
  (search ? shortlist(search) : []).map((dish) => ({
    dishId: dish.id,
    name: label(dish.name),
    price: dish.price,
    rating: typeof dish.rating === "number" ? dish.rating : null,
    vegType: dish.vegType ?? null,
    restaurantId: dish.restaurant.id ?? null,
    restaurantName: label(dish.restaurant.name),
  }));

export interface Facts {
  /** The model's whole final answer. Used only when it is exactly one of the codes above. */
  intent: string;
  search?: ShownPlace[];
  /** What the search covered, so an empty result can say which limits applied. */
  searched?: { city: string; maxDishPrice?: number };
  /** The message asked to add something to the cart. */
  wantedAdd?: boolean;
  /** The search asked for lighter food, which is judged by dish name only. */
  healthy?: boolean;
  menu?: { name: string; dishes: ShownDish[] };
  approval?: Approval;
  cancellation?: Cancellation;
  otherCancellable: number;
  cartOp?: CartOp;
  /** A removal, reduction or replacement in the cart that awaits the user's button. */
  proposal?: Proposal;
  /** What to say of a proposal this turn made that can no longer be confirmed. */
  closedProposal?: string;
  /** Whether `latestOrder` is the one the user asked to track. */
  tracked?: boolean;
  latestOrder?: { restaurant: string; status: string; total: number };
  cart?: { items: { name: string; quantity: number }[]; total: number };
  /** The shop confirmed a change made in this turn. */
  cartChanged?: boolean;
  /** What this turn itself committed. */
  committed?: Change[];
  refusals: string[];
  /** Set when `cartOp` is one the ledger shows was committed, although no answer came. */
  cartOpCommitted?: boolean;
  /**
   * Set when this request's operation ID belongs to an earlier request or turn (`replay`), or when
   * only part of this turn's own was carried out.
   */
  operation?: {
    status: OperationStatus | "CONFLICT";
    replay: boolean;
    /** This turn also proposed something the original had not attempted. */
    diverged: boolean;
    /** The original request also proposed a change that was never confirmed. */
    unconfirmedProposal?: boolean;
    changes: Change[];
    rejected: Action[];
    unconfirmed: Action[];
  };
  restrictionsMentioned: boolean;
  /** From the user's safety policy. */
  unsupported: string[];
  unresolved: string[];
  waived: string[];
  /** The food settings the shop enforces for this user, profile included. */
  inForce: { diet: string | null; allergens: string[] };
  /** `effectiveRestrictions` as the shop reported it during this turn. */
  verified?: { diet: string | null; allergens: string[]; maxTotal: number | null };
}

/** Catalog names are data from outside: kept to one short line each. */
const label = (name: unknown) => String(name ?? "").replace(/\s+/g, " ").slice(0, 60);
const dishes = (list: ShownDish[]) => list.map((dish) => `${label(dish.name)} (${dish.id}) ₹${dish.price}`).join(", ");

/** Quantities are listed together: "added 1 × A, 1 × B". */
function listChanges(changes: Change[]) {
  const done = changes.map((change) =>
    change.quantity === undefined
      ? `${label(change.name)} set to ${change.setQuantity}`
      : `added ${change.quantity} × ${label(change.name)}`,
  );
  return done.map((item, index) => (index && item.startsWith("added ") ? item.slice(6) : item)).join(", ");
}

const listActions = (actions: Action[]) =>
  actions
    .map(
      (action) =>
        (action.quantity === undefined
          ? `${label(action.name)} set to ${action.setQuantity}`
          : `${action.quantity} × ${label(action.name)}`) + (action.error ? ` (${action.error})` : ""),
    )
    .join(", ");

function operationLine(operation: NonNullable<Facts["operation"]>) {
  const line = outcomeLine(operation);
  return operation.unconfirmedProposal ? `${line} A further change it proposed was not confirmed and has not been made.` : line;
}

function outcomeLine({ status, replay, diverged, changes, rejected, unconfirmed }: NonNullable<Facts["operation"]>) {
  if (status === "CONFLICT") {
    return "That operation ID was already used for a different request or change, so nothing was changed. Send this as a new request.";
  }
  if (status === "PENDING") return "That request is still being processed, so I did not send it again. Check your cart in a moment.";
  const done = changes.length ? `Done: ${listChanges(changes)}.` : "";
  const missed = rejected.length ? `Not done: ${listActions(rejected)}.` : "";
  if (status === "UNCERTAIN") {
    return [
      "I could not confirm whether that request changed your cart, so I have not sent it again.",
      done,
      unconfirmed.length && changes.length ? `Unconfirmed: ${listActions(unconfirmed)}.` : "",
      missed,
      "Check your cart, then send a new request if something is missing.",
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (status === "PARTIAL") {
    return [
      replay
        ? "That request was already handled and only part of it was carried out, so I did not send it again."
        : "Only part of this request was carried out.",
      done,
      missed,
      diverged ? "Something proposed this time differed from the original request, so it was not changed." : "",
      "Send a new request for what is still missing.",
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (status === "REJECTED") {
    return ["That request was not carried out, and this message changed nothing.", missed].filter(Boolean).join(" ");
  }
  if (!changes.length) return "That request was already handled and changed nothing, so I did not repeat it.";
  return `That request was already carried out, so nothing was added or changed again. Originally: ${listChanges(changes)}.`;
}

/** The part of a reply that asks for a decision, and stops being true once it is made. */
export function proposalAsk({ proposal }: Facts) {
  if (!proposal) return undefined;
  const { kind, items, total, restaurant } = proposal.preview as {
    kind: "clear" | "update" | "replace";
    items: { name: string; quantity: number }[];
    total: number;
    restaurant: { name: string } | null;
  };
  const list = items.map((item) => `${item.quantity} × ${label(item.name)}`).join(", ");
  const action =
    kind === "clear"
      ? "To empty it"
      : `To ${kind === "update" ? "change it to" : "replace all of it with"} ${list} from ${label(restaurant!.name)}, total ₹${total}`;
  return `The proposed removal has not been applied. ${action}, press Confirm; otherwise press Keep my cart. A chat message does not confirm.`;
}

export function serverReply(facts: Facts): string {
  const lines: string[] = [];
  const { approval, cancellation, cartOp, latestOrder, cart, verified, search, menu } = facts;
  if (facts.operation) lines.push(operationLine(facts.operation));
  if (cartOp) {
    const known = facts.cartOpCommitted
      ? "Your last cart change is recorded as applied, although its answer did not reach me."
      : "I could not tell whether your last cart change was applied.";
    lines.push(`${known} Check your cart and confirm it is right before I change it again.`);
  }
  if (facts.unsupported.length) {
    lines.push(
      `I cannot enforce this requirement: ${facts.unsupported.join(", ")}. I, this assistant, have paused my own cart additions and previews, and have not verified any food for it. ` +
        "I can filter for dairy, egg, gluten, peanut, shellfish, soy and tree nuts. Accept in your food settings that this will not be checked, and ask the restaurant.",
    );
  }
  if (facts.unresolved.length) {
    lines.push(
      "I may not have understood a food requirement, so I, this assistant, have paused my own cart additions, previews and orders. " +
        "Check and save your food settings; only what is saved there or in your profile is enforced.",
    );
  }
  if (facts.unsupported.length || facts.unresolved.length) {
    lines.push(
      "This pause applies only to this assistant: ordering directly through the app or connected tools is not paused " +
        "and does not check that requirement.",
    );
  }
  if (search) {
    const shown = shortlist(search);
    const total = search.reduce((sum, place) => sum + place.dishes.length, 0);
    if (!shown.length) {
      const { diet, allergens } = facts.inForce;
      const where = facts.searched ? ` in ${label(facts.searched.city)}${facts.searched.maxDishPrice ? ` at or under ₹${facts.searched.maxDishPrice}` : ""}` : "";
      const applied = [diet ? `your ${diet} diet` : "", allergens.length ? `excluding ${allergens.join(", ")}` : ""].filter(Boolean);
      const limits = applied.length ? ` Applied to every search: ${applied.join(" and ")}.` : "";
      lines.push(`I found no dishes in the catalog that match${where}, within your limits.${limits} I have not changed your city, budget, diet or allergens, and have not substituted anything else. Try another dish or city.`);
    } else {
      const list = shown
        .map((dish, index) => `${index + 1}. ${label(dish.name)}, ${label(dish.restaurant.name)}, ₹${dish.price}${typeof dish.rating === "number" ? `, ★${dish.rating}` : ""}`)
        .join("\n");
      const more = total > shown.length ? ` (top ${shown.length} of ${total})` : "";
      lines.push(`Here are the best matches${more}:\n${list}\n`);
      if (facts.wantedAdd && !facts.cartChanged && !facts.proposal && !facts.approval && !facts.committed?.length) {
        lines.push("I have not added anything to your cart yet, because I will not choose a dish for you. Tell me which one (for example, “add number 1”) and how many.");
      }
      if (facts.healthy) {
        lines.push("Lighter dishes are picked by name (salads, bowls, grilled, sprouts, millet, idli). The catalog has no nutrition information.");
      }
    }
  }
  if (menu) {
    lines.push(
      menu.dishes.length
        ? `On the menu of ${label(menu.name)} for you: ${dishes(menu.dishes.slice(0, 20))}.`
        : `I found nothing on the menu of ${label(menu.name)} that fits your limits.`,
    );
  }
  if (cart) {
    const items = cart.items.map((item) => `${item.quantity} × ${label(item.name)}`).join(", ");
    const changed = facts.cartChanged ? "Cart updated. " : "";
    lines.push(changed + (items ? `Your cart: ${items}. Total ₹${cart.total}.` : "Your cart is empty."));
  }
  const refusals = [...new Set(facts.refusals)];
  if (refusals.includes("DISH_REJECTED_BY_USER")) lines.push("You said not to add that dish, so I did not.");
  if (refusals.includes("CART_CHANGES_STOPPED")) lines.push("You asked me to stop, so I did not change the cart.");
  const ask = proposalAsk(facts);
  if (ask || facts.closedProposal) {
    if (facts.committed?.length) lines.push(`Already done, separately from the proposal: ${listChanges(facts.committed)}.`);
    lines.push(ask ?? facts.closedProposal!);
  }
  if (refusals.length) lines.push(`A request was not carried out: ${refusals.join(", ")}.`);
  if (approval?.state === "PENDING" || approval?.state === "AWAITING_SECOND") {
    lines.push(
      approval.state === "PENDING"
        ? "This order has not been placed yet. Review the approval card and press its button to place it; a chat message does not."
        : "This order has not been placed yet. It needs a second press of the approval button.",
    );
  } else if (approval) {
    lines.push("I cannot confirm whether your approved order was placed. Check it with the approval card before ordering again.");
  }
  if (cancellation) {
    const name = label((cancellation.summary as { restaurant?: unknown }).restaurant ?? "this restaurant");
    if (cancellation.state === "PENDING") {
      lines.push(`Nothing has been cancelled. To cancel your order from ${name}, press Confirm cancellation.`);
      if (facts.otherCancellable) {
        lines.push(`You have ${facts.otherCancellable} other order(s) that can still be cancelled; if you meant another, tell me which.`);
      }
    } else {
      lines.push(`I cannot confirm whether your order from ${name} was cancelled. Check it with the cancellation card.`);
    }
  }
  const phrase = Object.hasOwn(PHRASES, facts.intent) ? PHRASES[facts.intent as keyof typeof PHRASES] : undefined;
  if (phrase) lines.push(phrase);
  else if (!lines.length && !latestOrder && !facts.restrictionsMentioned) lines.push(HELP);
  if (!approval && !cancellation) lines.push("No order was placed or cancelled by this message.");
  if (latestOrder) {
    const which = facts.tracked ? "The order you asked about" : "Your most recent order";
    lines.push(`${which} (${label(latestOrder.restaurant)}, ₹${latestOrder.total}) is recorded as ${latestOrder.status}.`);
  }
  if (facts.restrictionsMentioned) {
    if (verified) {
      const parts = [
        verified.diet ? `diet ${verified.diet}` : "",
        verified.allergens.length ? `excluding ${verified.allergens.join(", ")}` : "",
        verified.maxTotal === null ? "" : `order total up to ₹${verified.maxTotal}`,
      ].filter(Boolean);
      lines.push(
        `The shop reports these limits in force: ${parts.join("; ") || "none"}. They rest on the restaurants' own dish data, which cannot rule out traces.`,
      );
    } else {
      lines.push("The shop has not yet confirmed the requirement you mentioned. It will be sent with your next cart change or preview.");
    }
  }
  if (facts.waived.length) {
    lines.push(`Not checked, as you accepted: ${facts.waived.join(", ")}. No food here has been verified for it.`);
  }
  if (search || menu || cart || approval) {
    const { diet, allergens } = facts.inForce;
    const inForce = [diet ? `diet ${diet}` : "", allergens.length ? `excluding ${allergens.join(", ")}` : ""].filter(Boolean);
    lines.push(
      `Food settings in force: ${inForce.join("; ") || "none"}. Anything else you typed may not have been understood.`,
    );
  }
  return lines.join(" ");
}
