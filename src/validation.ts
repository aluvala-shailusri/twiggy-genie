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

/** Rupees with at most two decimals, at least one paisa. Infinity and NaN fail z.number(). */
const budget = z
  .number()
  .positive()
  .max(MAX_BUDGET_RUPEES)
  .refine((value) => toPaise(value) >= 1, "Must be at least 0.01")
  .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, "At most two decimal places");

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

export const searchSchema = z.strictObject({
  q: text(80).optional(),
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
