import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type pg from "pg";
import { z } from "zod";
import { ConfigError, describeError } from "../errors.js";
import { ALLERGENS, toPaise } from "../validation.js";
import { createPool, transaction, type Db } from "./pool.js";

const OFFICIAL_COUNTS = { restaurants: 120, dishes: 3000 };
const defaultDir = fileURLToPath(new URL("../../../twiggy_genie_v1", import.meta.url));

const text = z.string().refine((value) => value.trim() !== "" && !value.includes("\0"));
const rating = z.number().min(0).max(5);

const restaurantSchema = z.strictObject({
  id: z.string().regex(/^R\d{3}$/),
  name: text,
  city: text,
  cuisine: text,
  description: z.string().refine((value) => !value.includes("\0")),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  rating,
  open_hours: text,
  is_open: z.boolean(),
  price_band: z.int().min(1).max(4),
});

const dishSchema = z.strictObject({
  id: z.string().regex(/^D\d{4}$/),
  restaurant_id: z.string().regex(/^R\d{3}$/),
  name: text,
  veg_type: z.enum(["veg", "egg", "nonveg"]),
  jain_friendly: z.boolean(),
  spice_level: z.int().min(0).max(5),
  // null is kept as "unknown". An unrecognised allergen name is rejected, not guessed at.
  allergens: z.array(z.enum(ALLERGENS)).nullable(),
  price: z
    .number()
    .positive()
    .max(100_000)
    .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6),
  prep_minutes: z.int().min(1).max(1440),
  rating,
});

export interface Rejection {
  id: string;
  problems: string[];
}
export interface TableReport {
  records: number;
  inserted: number;
  updated: number;
  unchanged: number;
  rejected: Rejection[];
  /** Rows already in the database that the files no longer contain. They are left alone. */
  notInFiles: number;
}
export interface ImportReport {
  applied: boolean;
  restaurants: TableReport;
  dishes: TableReport;
}

async function readRecords(directory: string, file: string): Promise<unknown[]> {
  let data: unknown;
  try {
    data = JSON.parse((await readFile(join(directory, file), "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    throw new ConfigError(`Cannot read ${file} as JSON. Check DATASET_DIR.`);
  }
  if (!Array.isArray(data)) throw new ConfigError(`${file} must contain a JSON array.`);
  return data;
}

function validate<T extends { id: string }>(records: unknown[], schema: z.ZodType<T>) {
  const valid: T[] = [];
  const rejected: Rejection[] = [];
  const seen = new Set<string>();
  records.forEach((record, index) => {
    const result = schema.safeParse(record);
    const rawId = (record as { id?: unknown } | null)?.id;
    const id = typeof rawId === "string" ? rawId.slice(0, 20) : `record #${index + 1}`;
    if (!result.success) {
      const problems = result.error.issues.map((issue) => `invalid ${issue.path.join(".") || "record"}`);
      rejected.push({ id, problems: [...new Set(problems)] });
    } else if (seen.has(result.data.id)) {
      rejected.push({ id, problems: ["duplicate id"] });
    } else {
      seen.add(result.data.id);
      valid.push(result.data);
    }
  });
  return { valid, rejected };
}

/** Inserts new rows and rewrites only rows that differ, so a repeat run changes nothing. */
async function upsert(client: pg.PoolClient, table: string, columns: Record<string, string>, rows: object[]) {
  const names = Object.keys(columns);
  const others = names.filter((name) => name !== "id");
  // Table and column names are constants of this module; all values travel in $1.
  const { rows: written } = await client.query<{ inserted: boolean }>(
    `INSERT INTO ${table} AS t (${names.join(", ")})
     SELECT ${names.join(", ")}
       FROM jsonb_to_recordset($1::jsonb) AS x(${names.map((name) => `${name} ${columns[name]}`).join(", ")})
     ON CONFLICT (id) DO UPDATE SET ${others.map((name) => `${name} = EXCLUDED.${name}`).join(", ")}
       WHERE (${others.map((name) => `t.${name}`).join(", ")})
         IS DISTINCT FROM (${others.map((name) => `EXCLUDED.${name}`).join(", ")})
     RETURNING (t.xmax = 0) AS inserted`,
    [JSON.stringify(rows)],
  );
  const inserted = written.filter((row) => row.inserted).length;
  const { rows: extra } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${table} WHERE NOT (id = ANY($1))`,
    [rows.map((row) => (row as { id: string }).id)],
  );
  return {
    inserted,
    updated: written.length - inserted,
    unchanged: rows.length - written.length,
    notInFiles: extra[0]!.count,
  };
}

/**
 * Imports restaurants.json and dishes.json in one transaction. If any record is rejected,
 * or a count differs from `expected`, nothing is written.
 */
export async function importDataset(
  db: Db,
  directory: string,
  expected?: { restaurants: number; dishes: number },
): Promise<ImportReport> {
  const rawRestaurants = await readRecords(directory, "restaurants.json");
  const rawDishes = await readRecords(directory, "dishes.json");
  if (expected && (rawRestaurants.length !== expected.restaurants || rawDishes.length !== expected.dishes)) {
    throw new ConfigError(
      `Expected ${expected.restaurants} restaurants and ${expected.dishes} dishes, ` +
        `found ${rawRestaurants.length} and ${rawDishes.length}. Nothing was imported.`,
    );
  }

  const restaurants = validate(rawRestaurants, restaurantSchema);
  const dishes = validate(rawDishes, dishSchema);
  const restaurantIds = new Set(restaurants.valid.map((restaurant) => restaurant.id));
  dishes.valid = dishes.valid.filter((dish) => {
    if (restaurantIds.has(dish.restaurant_id)) return true;
    dishes.rejected.push({ id: dish.id, problems: ["unknown restaurant_id"] });
    return false;
  });

  const empty = { inserted: 0, updated: 0, unchanged: 0, notInFiles: 0 };
  const report: ImportReport = {
    applied: false,
    restaurants: { records: rawRestaurants.length, ...empty, rejected: restaurants.rejected },
    dishes: { records: rawDishes.length, ...empty, rejected: dishes.rejected },
  };
  if (restaurants.rejected.length || dishes.rejected.length) return report;

  await transaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(724002)");
    // A dish ID is a stable reference in active carts and past orders.
    const moved = await client.query<{ id: string }>(
      `SELECT d.id FROM dishes d
         JOIN jsonb_to_recordset($1::jsonb) AS incoming(id text, restaurant_id text) USING (id)
        WHERE d.restaurant_id <> incoming.restaurant_id ORDER BY d.id`,
      [JSON.stringify(dishes.valid)],
    );
    if (moved.rows.length) {
      report.dishes.rejected.push(...moved.rows.map(({ id }) => ({ id, problems: ["restaurant_id changed"] })));
      return;
    }
    Object.assign(
      report.restaurants,
      await upsert(
        client,
        "restaurants",
        {
          id: "text", name: "text", city: "text", cuisine: "text", description: "text",
          lat: "float8", lng: "float8", rating: "float8", open_hours: "text",
          is_open: "boolean", price_band: "smallint",
        },
        restaurants.valid,
      ),
    );
    Object.assign(
      report.dishes,
      await upsert(
        client,
        "dishes",
        {
          id: "text", restaurant_id: "text", name: "text", veg_type: "text", jain_friendly: "boolean",
          spice_level: "smallint", allergens: "text[]", price_paise: "integer",
          prep_minutes: "integer", rating: "float8",
        },
        dishes.valid.map(({ price, ...dish }) => ({ ...dish, price_paise: toPaise(price) })),
      ),
    );
  });
  report.applied = report.dishes.rejected.length === 0;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set.");
    process.exit(1);
  }
  // Node's default crash report would print the raw message and stack.
  process.on("uncaughtException", (error) => {
    console.error("Import failed:", describeError(error));
    process.exit(1);
  });
  let db: Db | undefined;
  try {
    db = createPool(url);
    const report = await importDataset(db, process.env.DATASET_DIR || defaultDir, OFFICIAL_COUNTS);
    console.log(JSON.stringify(report, null, 2));
    if (!report.applied) {
      console.error("Import failed: records were rejected, so nothing was written.");
      process.exitCode = 1;
    }
  } catch (error) {
    console.error("Import failed:", describeError(error));
    process.exitCode = 1;
  } finally {
    await db?.end();
  }
}
