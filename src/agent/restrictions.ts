/**
 * A first reading of one chat message, so that requirements do not depend on the model passing them
 * on. It knows some English and is not a recogniser of every allergy: the user's structured safety
 * settings are what is authoritative. What it reads only ever tightens them.
 */
import { ALLERGENS } from "../validation.js";

/** What the shop can enforce. */
export interface StatedRestrictions {
  diet?: "veg" | "jain" | "eggetarian";
  allergens?: string[];
  maxTotal?: number;
}

/** One message, sorted by what has to happen about it. */
export interface Reading {
  stated: StatedRestrictions;
  /** Named, but the shop cannot filter for it. */
  unsupported: string[];
  /** Too vague to apply. */
  unresolved: string[];
  /** The message speaks of an allergy or intolerance. */
  allergy: boolean;
  /** Parts of it are in a script this reader does not know. */
  unread: boolean;
  /** An instruction to stop: adding to the cart, or changing it at all. Not a food requirement. */
  stop?: "add" | "all";
  /** An instruction not to order. */
  noOrder: boolean;
  /** Dishes the user says not to add, in their words. */
  rejected: string[];
  /** The message talks about a requirement. */
  mentioned: boolean;
}

type Allergen = (typeof ALLERGENS)[number];

const ALLERGEN_WORDS: Record<Allergen, RegExp> = {
  dairy: /\b(dairy|milk|lactose)\b/,
  egg: /\b(eggs?|eggless)\b/,
  gluten: /\b(gluten|wheat)\b/,
  peanut: /\b(peanuts?|groundnuts?)\b/,
  shellfish: /\b(shellfish|prawns?|shrimps?|crabs?)\b/,
  soy: /\b(soy|soya)\b/,
  tree_nut: /\b(tree[ _-]?nuts?|cashews?|almonds?|walnuts?|pistachios?)\b/,
};

/** Foods the shop has no filter for, recognised even as "X free". */
const UNSUPPORTED_FOOD =
  /\b(sesame|mustard|fish|seafood|celery|lupin|sulphites?|mushrooms?|onions?|garlic|kiwi|bananas?|strawberr(?:y|ies)|mango(?:es)?|tomato(?:es)?|potato(?:es)?|coconut|corn|chocolate|honey|meat|pork|beef|chicken|mutton|alcohol|msg|sugar|paneer|cheese|butter|ghee|curd)\b/;
const UNSUPPORTED_DIET = /\b(halal|kosher|keto(?:genic)?|paleo|diabetic|sattvic|low[ -](?:carb|sugar|salt|sodium|fat))\b/g;

/** Words after "no" or "without" that begin something other than a food. */
const NOT_A_FOOD = new Set(
  ("problem thanks thank need needs more worries rush idea way longer one other others change changes that thats this it " +
    "i we you they he she yes ok okay wait sorry not issue hurry thing nothing cancel add order find show get give make " +
    "put remove then so but please can could what which my me delivery doubt sir madam dont do time reason matter use " +
    "point further thankyou all of them anything something everything else another").split(" "),
);
/** Words that may stand around a food without naming it. */
const FILLER = /^(?:(?:any|the|a|an|added|extra|to|both|of|no|all|even|some|eating|having)\s+)+/;
const TRAILER = /(?:\s+(?:please|pls|at all|in (?:it|my food|the food|anything)|either|too|also|for me|products?|at any cost))+$/;

/** An explicit "do not add X". "Anything", "it" and the like name no dish. */
const REJECTION = /\b(?:don't|dont|do not) (?:add|include|want|order|get)\s+/g;
const rejections = (text: string) =>
  [...text.matchAll(REJECTION)].flatMap((match) => {
    const rest = text.slice(match.index + match[0].length);
    // A dish ID has digits, which end a list of foods.
    const id = /^(?:(?:the|more|another|dish)\s+)*([a-z]+\d+)\b/.exec(rest)?.[1];
    if (id) return [id];
    return listed(rest)
      .map(({ name }) => name.replace(/^(?:more|another)\s+/, "").replace(/\s+(?:to|in|into) (?:my |the )?cart\b.*$/, ""))
      .filter((name) => name.length > 2);
  });

/** Whether one of those names this dish: by its ID, or by whole words of its name. */
export function rejects(rejected: string[], dishId: string, dishName: string) {
  const words = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/s\b/g, "").trim()} `;
  return rejected.some((item) => item === dishId.toLowerCase() || words(dishName).includes(words(item)));
}

const ALLERGY_WORD = /\b(allerg\w*|intoleran\w*|anaphyla\w*)\b/;
/** Each is followed by a list of what must be left out. */
const LISTS = [
  /\b(?:allerg\w*|intoleran\w*)\s*(?:to\b|:)\s*/g,
  /\b(?:can't|cant|cannot|can not) (?:eat|have)\s+/g,
  /\b(?:no|without|avoid|excluding|exclude|hold the|free (?:of|from))\s+/g,
];
/** Usually a choice of dish: only foods known by name are read as requirements. */
const PREFERENCE = /\b(?:don't|dont|do not) (?:add|include|want)\s+/g;
const PARTICULAR = /^(?:the|that|this|a|an|my|another)\b/;

const STOP_ADDING =
  /\b(?:(?:do not|don't|dont) add (?:anything|any more|more)|add nothing|stop adding)\b(?!(?: else| more)? (?:except|but|other than))/;
const STOP_CHANGING =
  /\b(?:(?:do not|don't|dont) (?:change|touch|modify|update) (?:my |the )?cart|stop changing (?:my |the )?cart)\b|^\s*stop[.! ]*$/;
const NO_ORDER = /\b(?:(?:do not|don't|dont) (?:place (?:the |my |this |that )?order|order (?:it|this|that|anything))|stop the order)\b/;
/** A letter outside the Latin script. */
const OTHER_SCRIPT = /(?!\p{Script=Latin})\p{L}/u;

/** Reads "a, b and c" from the start of `text`, up to where it stops being a list of foods. */
function listed(text: string) {
  const items: { name: string; particular: boolean }[] = [];
  const clause = text.split(/[.;:!?\n()]/)[0]!;
  for (const raw of clause.split(/\s*(?:,|&|\/|\+|\band\b|\bor\b|\bnor\b)\s*/)) {
    const name = raw.trim().replace(FILLER, "").replace(TRAILER, "").trim();
    if (!name) continue;
    const first = name.split(/\s+/)[0]!.replace(/'/g, "");
    if (NOT_A_FOOD.has(first) || /\d/.test(first)) break;
    items.push({ name, particular: PARTICULAR.test(raw.trim()) });
  }
  return items;
}

/** A food this reader knows by name, whether or not the shop can filter for it. */
const known = (word: string) =>
  /\bnuts?\b/.test(word) || UNSUPPORTED_FOOD.test(word) || ALLERGENS.some((name) => ALLERGEN_WORDS[name].test(word));

const DIETS = [
  /\b(?:i am|i'm|im|we are|we're)\s+(?:a\s+|strictly\s+|pure\s+)?(vegetarian|veg|eggetarian)\b/,
  /\b(?:only|strictly|pure)\s+(vegetarian|veg|eggetarian)\b/,
  /(?<!non[ -])\b(vegetarian|veg|eggetarian)(?:\s+(?:food|dishes|options))?\s+(?:only|please)\b/,
];
/** "₹1,000" and "1.5k" read as 1000 and 1500, so one pattern can find the amount. */
export const plainAmounts = (text: string) =>
  text
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/\b(\d+(?:\.\d+)?)\s?k\b/g, (_, n: string) => String(Math.round(Number(n) * 1000)));
const AMOUNT = String.raw`\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})\b`;
const ORDER_WORD = String.raw`(?:whole|entire|overall|complete|full|total)\s+(?:order|meal|bill|cart|total)`;
// A total for the whole order. "Under ₹600" on its own is a price for one dish and is not matched here.
const BUDGET = new RegExp(
  String.raw`\b(?:(?:max(?:imum)?\s+)?budget(?:\s+(?:is|of|limit|limit is))?|total(?:\s+order)?(?:\s+(?:under|below|within|at most|up to|upto))?|spend(?:\s+(?:under|at most|no more than))?` +
    String.raw`|${ORDER_WORD}(?:\s+(?:(?:must|should|has to|have to)\s+)?(?:to\s+)?(?:be\s+)?(?:under|below|within|less than|at most|up to|upto|no more than|not more than|not exceeding))?` +
    String.raw`|(?:do not|don't|dont|must not|should not|shouldn't|never)\s+exceed)${AMOUNT}`,
);

export function readRestrictions(message: string): Reading {
  const text = message.toLowerCase().replace(/[\u2018\u2019]/g, "'");
  const stated: StatedRestrictions = {};
  const allergens = new Set<Allergen>();
  const unsupported = new Set<string>();
  const unresolved = new Set<string>();

  /** Sorts one named food into enforceable or not. */
  const food = (item: string) => {
    let rest = item;
    let found = false;
    for (const name of ALLERGENS) {
      if (!ALLERGEN_WORDS[name].test(rest)) continue;
      allergens.add(name);
      found = true;
      rest = rest.replace(new RegExp(ALLERGEN_WORDS[name], "g"), " ");
    }
    if (/\bnuts?\b/.test(rest)) unresolved.add("nuts");
    else if (!found) unsupported.add(item.split(/\s+/).slice(0, 3).join(" ").slice(0, 40));
  };

  for (const pattern of LISTS) {
    for (const match of text.matchAll(pattern)) {
      listed(text.slice(match.index + match[0].length)).forEach((item) => food(item.name));
    }
  }
  for (const match of text.matchAll(PREFERENCE)) {
    for (const { name, particular } of listed(text.slice(match.index + match[0].length))) {
      if (ALLERGENS.some((allergen) => ALLERGEN_WORDS[allergen].test(name)) || (!particular && known(name))) food(name);
    }
  }
  // "peanut allergy", "lactose intolerant". An unknown word there may be anything.
  for (const [, word] of text.matchAll(/\b([a-z]+)\s+(?:allerg(?:y|ies)|intoleran(?:t|ce))\b/g)) {
    if (known(word!)) food(word!);
  }
  for (const [, word] of text.matchAll(/\b([a-z]+)[ -]free\b/g)) if (known(word!)) food(word!);
  if (/\beggless\b/.test(text)) allergens.add("egg");

  const allergy = ALLERGY_WORD.test(text);
  // Whatever the sentence's shape, an allergen named beside the word "allergy" is excluded.
  if (allergy) for (const name of ALLERGENS) if (ALLERGEN_WORDS[name].test(text)) allergens.add(name);

  const not = (word: string) => new RegExp(`\\b(?:not|non)[ -](?:a )?${word}\\b`).test(text);
  if (/\bvegan\b/.test(text) && !not("vegan")) {
    // Vegetarian is applied as a floor; it is not vegan.
    stated.diet = "veg";
    unsupported.add("vegan");
  }
  if (/\bjain\b/.test(text) && !not("jain")) stated.diet = "jain";
  else if (!stated.diet) {
    const diet = DIETS.map((pattern) => pattern.exec(text)?.[1]).find(Boolean);
    if (diet) stated.diet = diet === "eggetarian" ? "eggetarian" : "veg";
  }
  for (const [name] of text.matchAll(UNSUPPORTED_DIET)) unsupported.add(name);

  const budget = BUDGET.exec(plainAmounts(text))?.[1];
  if (budget && Number(budget) > 0 && Number(budget) <= 100_000) stated.maxTotal = Number(budget);
  if (allergens.size) stated.allergens = [...allergens].sort();
  const unread = OTHER_SCRIPT.test(message);
  const stop = STOP_CHANGING.test(text) ? "all" : STOP_ADDING.test(text) ? "add" : undefined;

  return {
    stated,
    unsupported: [...unsupported].slice(0, 10),
    unresolved: [...unresolved],
    allergy,
    unread,
    ...(stop ? { stop } : {}),
    noOrder: NO_ORDER.test(text),
    rejected: rejections(text),
    mentioned: allergy || unread || unsupported.size + unresolved.size > 0 || Object.keys(stated).length > 0,
  };
}

const DIET_ORDER = ["jain", "veg", "eggetarian"];

/** Both sets of limits together. Nothing is ever relaxed. */
export function combine(a: StatedRestrictions, b: StatedRestrictions): StatedRestrictions {
  const diet = DIET_ORDER.find((name) => name === a.diet || name === b.diet) as StatedRestrictions["diet"];
  const allergens = [...new Set([...(a.allergens ?? []), ...(b.allergens ?? [])])].sort();
  const totals = [a.maxTotal, b.maxTotal].filter((value) => value !== undefined);
  return {
    ...(diet ? { diet } : {}),
    ...(allergens.length ? { allergens } : {}),
    ...(totals.length ? { maxTotal: Math.min(...totals) } : {}),
  };
}
