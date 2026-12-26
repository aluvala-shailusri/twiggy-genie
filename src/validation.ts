import { z } from "zod";

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export const ALLERGENS = ["dairy", "egg", "gluten", "peanut", "shellfish", "soy", "tree_nut"] as const;
const MAX_BUDGET_RUPEES = 100_000;

export const toPaise = (rupees: number) => Math.round(rupees * 100);

// PostgreSQL cannot store NUL, so every free-text input is built on this.
const string = z.string().refine((value) => !value.includes("\0"), "Must not contain NUL characters");
const email = string.trim().toLowerCase().max(254).pipe(z.email());
const password = (min: number) => string.min(min).max(128);
const text = (max: number) => string.trim().min(1).max(max);
const diet = z.enum(DIETS);

// An unknown allergen is rejected rather than dropped, so it can never be silently ignored.
const allergens = z
  .array(z.string().trim().toLowerCase().pipe(z.enum(ALLERGENS)))
  .max(50)
  .transform((list) => [...new Set(list)]);

/**
 * Rupees with at most two decimals, so at least one paisa. The check is exact: a number passes
 * only if it is the double nearest to a whole number of paise, as 0.07 and 19.99 are.
 * Infinity and NaN fail z.number().
 */
const budget = z
  .number()
  .positive()
  .max(MAX_BUDGET_RUPEES)
  .refine((value) => toPaise(value) / 100 === value, "At most two decimal places");

/**
 * What a caller is told about a rejected input. Zod's message for unknown keys quotes them,
 * and they are whatever the caller sent, so it is replaced.
 */
export const invalidInput = (error: z.ZodError) =>
  error.issues.map((issue) => ({
    field: issue.path.join("."),
    message: issue.code === "unrecognized_keys" ? "Unrecognized key" : issue.message,
  }));

export const signupSchema = z.object({ email, password: password(8) });
export const loginSchema = z.object({ email, password: password(1) });

export const profilePatchSchema = z
  .strictObject({
    fullName: text(100).nullable(),
    address: text(500).nullable(),
    city: text(80).nullable(),
    diet,
    allergens,
    defaultBudget: budget.nullable(),
    lat: z.number().min(-90).max(90).nullable(),
    lng: z.number().min(-180).max(180).nullable(),
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, "No fields to update")
  .refine(
    (patch) => (patch.lat === undefined) === (patch.lng === undefined) && (patch.lat === null) === (patch.lng === null),
    "Send lat and lng together",
  );

export const evalTokenSchema = z.object({
  diet,
  allergens: allergens.default([]),
  city: text(80),
  // Most official intents have no budget.
  budget: budget.nullish(),
});

export const mcpTokenSchema = z.object({ expiresInDays: z.int().min(1).max(90).default(30) });
export const idSchema = z.uuid();

export const MAX_LINE_QUANTITY = 50;

/** Tighten-only limits from a conversation. `maxTotal` is in rupees. */
export const restrictionsSchema = z.strictObject({
  diet: diet.optional(),
  allergens: allergens.optional(),
  maxTotal: budget.optional(),
});

/** The user's food safety settings, saved as a whole against the version they were shown. */
export const safetySettingsSchema = z.strictObject({
  version: z.int().min(0),
  diet: z.enum(["veg", "jain", "eggetarian"]).nullable(),
  allergens,
  /** Exactly the unsupported requirements listed, which the user accepts will not be checked. */
  acceptUnchecked: z.array(text(40)).max(50).default([]),
  /** Exactly what these settings take away: allergen names, and `diet` for a looser diet. */
  confirmRemovals: z.array(text(40)).max(50).default([]),
  /** The settings are complete for messages written in other languages. */
  otherLanguagesCovered: z.boolean().optional(),
});

export const searchSchema = z.strictObject({
  /** Words that must all appear in a dish's own name. A restaurant's name or cuisine never stands in for its menu. */
  q: text(80).optional(),
  /** Only restaurants whose name contains this. Their dishes are still checked against every other filter. */
  restaurantName: text(80).optional(),
  /** What the dish is made of, as the catalog records it. Unlike `diet`, this is a preference, not a safety limit. */
  vegType: z.enum(["veg", "egg", "nonveg"]).optional(),
  /** Lighter dishes only, judged from the dish name (salads, bowls, grilled, sprouts, millet, idli). The catalog holds no nutrition data. */
  healthy: z.boolean().optional(),
  city: text(80).optional(),
  cuisine: text(40).optional(),
  diet: diet.optional(),
  /** Minimum spice level. */
  spice: z.int().min(0).max(5).optional(),
  maxDishPrice: budget.optional(),
  maxEtaMinutes: z.int().min(1).max(1440).optional(),
  minRating: z.number().min(0).max(5).optional(),
  limit: z.int().min(1).max(50).default(10),
  restrictions: restrictionsSchema.optional(),
});

export const catalogIdSchema = text(20);

export const addToCartSchema = z
  .strictObject({
    dishId: catalogIdSchema,
    /** Added to what is already in the cart. */
    quantity: z.int().min(1).max(MAX_LINE_QUANTITY).optional(),
    /** Replaces the line's quantity; 0 removes it. */
    setQuantity: z.int().min(0).max(MAX_LINE_QUANTITY).optional(),
    replaceCart: z.boolean().default(false),
    restrictions: restrictionsSchema.optional(),
  })
  .refine(
    (input) => (input.quantity === undefined) !== (input.setQuantity === undefined),
    "Send exactly one of quantity or setQuantity",
  );

export const previewSchema = z.strictObject({ restrictions: restrictionsSchema.optional() });
export const placeOrderSchema = z.strictObject({ confirmationId: text(64) });
export const orderRefSchema = z.strictObject({ orderId: text(64) });
