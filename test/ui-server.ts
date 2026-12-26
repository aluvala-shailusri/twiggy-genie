/**
 * Local backend for looking at the UI: `npm run ui:server`. It runs the real application on a
 * throwaway PostgreSQL and a scripted stand-in for the model. It reads no `.env`, so it cannot
 * reach Supabase or Gemini. Accounts and orders made here are lost when it stops.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ModelProvider } from "../src/agent/provider.js";
import { createApp } from "../src/app.js";
import { importDataset } from "../src/db/seed.js";
import { fixtures, writeDataset } from "./fixtures.js";
import { startDatabase } from "./helpers.js";

const PORT = 3000;

const provider: ModelProvider = {
  async generate() {
    return { parts: [{ text: "NONE" }], finishReason: "STOP", usage: { promptTokens: 1, outputTokens: 1 } };
  },
};

const database = await startDatabase();
const official = fileURLToPath(new URL("../../twiggy_genie_v1", import.meta.url));
if (existsSync(official)) {
  await importDataset(database.db, official);
  console.log("Loaded the local official dataset.");
} else {
  const dataset = await writeDataset(fixtures());
  await importDataset(database.db, dataset.directory);
  await dataset.remove();
  console.log("Official dataset not found: loaded the small synthetic test data.");
}

const app = createApp({ db: database.db, agent: { provider }, production: false });
const server = app.listen(PORT, "127.0.0.1", (error) => {
  if (error) throw error;
  console.log(`Preview API on http://127.0.0.1:${PORT} (scripted model, throwaway database). Ctrl+C stops it.`);
});

for (const name of ["SIGINT", "SIGTERM"] as const) {
  process.once(name, async () => {
    server.close();
    server.closeAllConnections();
    await app.locals.close().catch(() => {});
    await database.stop().catch(() => {});
    process.exit(0);
  });
}
