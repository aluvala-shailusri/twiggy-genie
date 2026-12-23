import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describeError } from "../errors.js";
import { createPool, transaction, type Db } from "./pool.js";

const migrationsDir = new URL("../../../migrations/", import.meta.url);

/** Applies pending SQL files in name order, all in one transaction. */
export async function migrate(db: Db): Promise<string[]> {
  const files = (await readdir(fileURLToPath(migrationsDir))).filter((name) => name.endsWith(".sql")).sort();

  return transaction(db, async (client) => {
    // Serialises concurrent runs; released when the transaction ends.
    await client.query("SELECT pg_advisory_xact_lock(724001)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    await client.query("ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY");

    const { rows } = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const done = new Set(rows.map((row) => row.name));
    const applied: string[] = [];
    for (const name of files.filter((file) => !done.has(file))) {
      await client.query(await readFile(new URL(name, migrationsDir), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      applied.push(name);
    }
    return applied;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set.");
    process.exit(1);
  }
  // Node's default crash report would print the raw message and stack.
  process.on("uncaughtException", (error) => {
    console.error("Migration failed:", describeError(error));
    process.exit(1);
  });
  let db: Db | undefined;
  try {
    db = createPool(url);
    const applied = await migrate(db);
    console.log(applied.length ? `Applied: ${applied.join(", ")}` : "No pending migrations.");
  } catch (error) {
    console.error("Migration failed:", describeError(error));
    process.exitCode = 1;
  } finally {
    await db?.end();
  }
}
