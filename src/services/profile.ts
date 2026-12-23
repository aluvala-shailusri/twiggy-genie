import type { z } from "zod";
import type { Db } from "../db/pool.js";
import { toPaise, type profilePatchSchema } from "../validation.js";

const FIELDS = `full_name AS "fullName", address, city, diet, allergens, default_budget_paise AS "budgetPaise", lat, lng`;

interface Row {
  fullName: string | null;
  address: string | null;
  city: string | null;
  diet: string | null;
  allergens: string[];
  budgetPaise: number | null;
  lat: number | null;
  lng: number | null;
}

// Coordinates appear only once the user has set them.
const toProfile = ({ budgetPaise, lat, lng, ...rest }: Row) => ({
  ...rest,
  ...(lat === null || lng === null ? {} : { lat, lng }),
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
    lat: patch.lat,
    lng: patch.lng,
  }).filter(([, value]) => value !== undefined);

  const assignments = changes.map(([column], index) => `${column} = $${index + 2}`);
  // Coordinates belong to the old city; drop them when the city changes without new ones.
  const city = changes.findIndex(([column]) => column === "city");
  if (city >= 0 && patch.lat === undefined) {
    for (const column of ["lat", "lng"]) {
      assignments.push(`${column} = CASE WHEN city IS DISTINCT FROM $${city + 2} THEN NULL ELSE ${column} END`);
    }
  }
  // Every change makes earlier order confirmations stale.
  assignments.push("version = version + 1", "updated_at = now()");
  const { rows } = await db.query<Row>(
    `UPDATE profiles SET ${assignments.join(", ")} WHERE user_id = $1 RETURNING ${FIELDS}`,
    [userId, ...changes.map(([, value]) => value)],
  );
  return rows[0] && toProfile(rows[0]);
}
