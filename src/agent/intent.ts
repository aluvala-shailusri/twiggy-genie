/**
 * What a message asks of the catalog, read from the user's own words so that a search does not depend on
 * the model remembering to pass it on. It only narrows a search (dish type, price cap, lighter food); safety
 * limits such as diet and allergens are read in restrictions.ts and the shop's own saved settings.
 */

export interface Intent {
  /** Non-vegetarian or vegetarian dishes were asked for by name. */
  vegType?: "veg" | "nonveg";
  /** A price for one dish, in rupees. */
  maxDishPrice?: number;
  /** Lighter food: the message says healthy or light. */
  healthy?: boolean;
  /** What the person wants done: look, add to the cart, price the order, or place it. */
  action: "search" | "add" | "preview" | "place" | "other";
  quantity?: number;
}

const NON_VEG = /\bnon[ -]?veg(?:etarian)?\b/;
const VEG = /(?<!non[ -]?)\bveg(?:etarian)?\b/;
const PRICE = /\b(?:under|below|less than|within|upto|up to|at most|max(?:imum)?|cheaper than)\s*(?:rs\.?|inr|₹)?\s*(\d{2,5})\b|(?:₹|rs\.?\s*)(\d{2,5})\b/;
const HEALTHY = /\bhealth(?:y|ier)\b|\blight (?:lunch|meal|dinner|food)\b|\bdiet food\b/;
const PLACE = /\b(?:place|confirm|complete|finali[sz]e)\b.*\border\b|\bplace (?:a|an|the|my|this|that|one)\b|\border (?:it|this|that|now)\b|\bcheck ?out\b/;
const PREVIEW = /\b(?:preview|review|show)\b.*\border\b|\border (?:summary|preview)\b|\bready to order\b/;
const ADD = /\b(?:add|put|include)\b|\bi(?:'ll| will)? (?:take|have|want)\b|\bget me\b/;
const QUANTITY = /\b(\d{1,2}|one|two|three|four|five)\s*(?:x|×|plates?|portions?|servings?)?\s+(?:of\s+)?[a-z]/;
const WORD_NUMBER: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };

export function readIntent(message: string): Intent {
  const text = message.toLowerCase().replace(/[‘’]/g, "'");
  const intent: Intent = { action: "search" };

  // Both named ("veg and non-veg") is no preference at all.
  const nonveg = NON_VEG.test(text);
  const veg = VEG.test(text);
  if (nonveg && !veg) intent.vegType = "nonveg";
  else if (veg && !nonveg) intent.vegType = "veg";

  const price = PRICE.exec(text);
  const cap = Number(price?.[1] ?? price?.[2]);
  if (cap > 0 && cap <= 100_000) intent.maxDishPrice = cap;

  if (HEALTHY.test(text)) intent.healthy = true;

  // Mentioning the word "order" is not a request to place one: it takes an act of ordering.
  if (PREVIEW.test(text)) intent.action = "preview";
  else if (PLACE.test(text)) intent.action = "place";
  else if (ADD.test(text)) intent.action = "add";
  else if (!/\b(?:find|show|suggest|recommend|what|which|search|options?|any)\b|\?/.test(text)) intent.action = "other";

  const quantity = QUANTITY.exec(text);
  if (quantity) {
    const raw = quantity[1]!;
    const count = /^\d+$/.test(raw) ? Number(raw) : WORD_NUMBER[raw];
    if (count && count > 0 && count <= 20) intent.quantity = count;
  }
  return intent;
}

/**
 * The search arguments the message makes certain. The model's own arguments stay unless the message
 * states the same thing more strictly, and a stated dish type or price is never dropped.
 */
export function narrowSearch(args: Record<string, unknown>, intent: Intent): Record<string, unknown> {
  const next = { ...args };
  if (intent.vegType) next.vegType = intent.vegType;
  if (intent.maxDishPrice !== undefined) {
    const given = Number(args.maxDishPrice);
    next.maxDishPrice = Number.isFinite(given) && given > 0 ? Math.min(given, intent.maxDishPrice) : intent.maxDishPrice;
  }
  if (intent.healthy) next.healthy = true;
  return next;
}
