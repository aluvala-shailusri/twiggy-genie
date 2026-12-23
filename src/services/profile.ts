import type { z } from "zod";
import type { Db } from "../db/pool.js";
import { toPaise, type profilePatchSchema } from "../validation.js";

const FIELDS = `full_name AS "fullName", address, city, diet, allergens, default_budget_paise AS "budgetPaise"`;

interface Row {
  fullName: string | null;
  address: string | null;
  city: string | null;
  diet: string | null;
  allergens: string[];
  budgetPaise: number | null;
}

const toProfile = ({ budgetPaise, ...rest }: Row) => ({
  ...rest,
  defaultBudget: budgetPaise === null ? null : budgetPaise / 100,
});

export async function getProfile(db: Db, userId: string) {
  const { rows } = await db.query<Row>(`SELECT ${FIELDS} FROM profiles WHERE user_id = $1`, [userId]);
  return rows[0] && toProfile(rows[0]);
}

export async function updateProfile(db: Db, userId: string, patch: z.infer<typeof profilePatchSchema>) {
  const { defaultBudget } = patch;
  // Column names come only from this list, never from the request.
  const changes = Object.entries({
    full_name: patch.fullName,
    address: patch.address,
    city: patch.city,
    diet: patch.diet,
    allergens: patch.allergens,
    default_budget_paise: defaultBudget == null ? defaultBudget : toPaise(defaultBudget),
  }).filter(([, value]) => value !== undefined);

  const assignments = changes.map(([column], index) => `${column} = $${index + 2}`).join(", ");
  const { rows } = await db.query<Row>(
    `UPDATE profiles SET ${assignments}, updated_at = now() WHERE user_id = $1 RETURNING ${FIELDS}`,
    [userId, ...changes.map(([, value]) => value)],
  );
  return rows[0] && toProfile(rows[0]);
}
