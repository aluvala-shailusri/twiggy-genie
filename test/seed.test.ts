import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { importDataset } from "../src/db/seed.js";
import { ConfigError } from "../src/errors.js";
import { fixtures, writeDataset } from "./fixtures.js";
import { startDatabase } from "./helpers.js";

const official = fileURLToPath(new URL("../../twiggy_genie_v1", import.meta.url));

describe("dataset import", () => {
  let database: Awaited<ReturnType<typeof startDatabase>>;
  before(async () => {
    database = await startDatabase();
  });
  after(async () => {
    await database?.stop();
  });

  async function run(data: ReturnType<typeof fixtures>) {
    const dataset = await writeDataset(data);
    try {
      return await importDataset(database.db, dataset.directory);
    } finally {
      await dataset.remove();
    }
  }
  const summary = ({ inserted, updated, unchanged, notInFiles }: Record<string, unknown>) => ({
    inserted, updated, unchanged, notInFiles,
  });
  const count = async (table: string) =>
    (await database.db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;

  test("a rejected record is reported and nothing at all is written", async () => {
    const data = fixtures();
    Object.assign(data.dishes[0]!, { price: -1 });
    Object.assign(data.dishes[1]!, { allergens: ["sesame"] });
    Object.assign(data.dishes[2]!, { restaurant_id: "R999" });
    delete (data.dishes[3] as Partial<(typeof data.dishes)[number]>).allergens;
    data.dishes.push({ ...data.dishes[4]! });
    const report = await run(data);
    assert.equal(report.applied, false);
    assert.deepEqual(
      report.dishes.rejected.map((entry) => [entry.id, entry.problems[0]]),
      [
        ["D0001", "invalid price"],
        ["D0002", "invalid allergens.0"],
        ["D0004", "invalid allergens"],
        ["D0005", "duplicate id"],
        ["D0003", "unknown restaurant_id"],
      ],
    );
    assert.deepEqual([await count("restaurants"), await count("dishes")], [0, 0]);
  });

  test("unexpected record counts and unreadable files stop the import", async () => {
    const dataset = await writeDataset(fixtures());
    try {
      await assert.rejects(importDataset(database.db, dataset.directory, { restaurants: 120, dishes: 3000 }), ConfigError);
    } finally {
      await dataset.remove();
    }
    await assert.rejects(importDataset(database.db, dataset.directory), ConfigError);
    assert.equal(await count("restaurants"), 0);
  });

  test("repeat runs are idempotent, changes are counted and nothing is deleted", async () => {
    const data = fixtures();
    const first = await run(data);
    assert.equal(first.applied, true);
    assert.deepEqual(summary({ ...first.dishes }), { inserted: 9, updated: 0, unchanged: 0, notInFiles: 0 });
    assert.deepEqual(summary({ ...(await run(data)).dishes }), { inserted: 0, updated: 0, unchanged: 9, notInFiles: 0 });

    data.dishes[0]!.price = 550.5;
    data.dishes.pop();
    const third = await run(data);
    assert.deepEqual(summary({ ...third.dishes }), { inserted: 0, updated: 1, unchanged: 7, notInFiles: 1 });
    assert.equal(await count("dishes"), 9);
    const { rows } = await database.db.query("SELECT price_paise, allergens FROM dishes WHERE id IN ('D0001', 'D0006') ORDER BY id");
    assert.deepEqual(rows, [
      { price_paise: 55050, allergens: [] },
      { price_paise: 10000, allergens: null },
    ]);
  });

  test("a reassigned dish rejects the whole import before restaurant changes", async () => {
    const data = fixtures();
    await run(data);
    data.dishes[0]!.restaurant_id = "R002";
    data.restaurants[0]!.name = "Should never be saved";
    const result = await run(data);
    assert.equal(result.applied, false);
    assert.deepEqual(result.dishes.rejected, [{ id: "D0001", problems: ["restaurant_id changed"] }]);
    const saved = await database.db.query("SELECT restaurant_id, r.name FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE d.id = 'D0001'");
    assert.deepEqual(saved.rows, [{ restaurant_id: "R001", name: "Kitchen R001" }]);
  });

  test("the official files import completely", { skip: !existsSync(official) && "dataset not present" }, async () => {
    const counts = { restaurants: 120, dishes: 3000 };
    const fresh = await startDatabase();
    try {
      const first = await importDataset(fresh.db, official, counts);
      assert.equal(first.applied, true);
      assert.deepEqual([first.restaurants.inserted, first.dishes.inserted], [120, 3000]);
      const second = await importDataset(fresh.db, official, counts);
      assert.deepEqual([second.restaurants.unchanged, second.dishes.unchanged], [120, 3000]);
    } finally {
      await fresh.stop();
    }
  });
});
