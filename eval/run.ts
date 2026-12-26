/**
 * M6 evaluation runner: `npm run eval` (scripted stand-in model, free) or `npm run eval:live` (Gemini, paid).
 *
 * Each intent in twiggy_genie_v1/intents.json gets a fresh synthetic user with the intent's profile, one
 * chat message through the real HTTP API and agent loop, and is scored from the server's own records. Everything
 * runs against a throwaway local PostgreSQL loaded with the official dataset: DATABASE_URL is never read, no
 * order is ever approved, and nothing outside the temporary database changes.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { geminiProvider, type ModelProvider } from "../src/agent/provider.js";
import { importDataset } from "../src/db/seed.js";
import { serve, startDatabase } from "../test/helpers.js";
import { feasible, injectionTexts, toFact, type RawDish, type RawRestaurant } from "./oracle.js";
import { policyModel } from "./policy-model.js";
import { renderReport, summarize, type Row } from "./report.js";
import { MalformedExpectation, parseExpect, parseProfile, score, type DishFact } from "./score.js";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const option = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const mode = (option("mode") ?? "scripted") as "scripted" | "live";
if (mode !== "scripted" && mode !== "live") fail(`--mode must be scripted or live, not "${mode}".`);

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const root = resolve(import.meta.dirname, "../..");
const datasetDir = resolve(option("dataset") ?? join(root, "twiggy_genie_v1"));
const outDir = resolve(option("out") ?? join(root, "eval/reports", mode));
const only = option("ids")?.split(",").map(Number);
const limit = option("limit") ? Number(option("limit")) : undefined;

/** Live runs spend money and send synthetic profiles to Google: they need the key, the model and an explicit flag. */
let provider: ModelProvider;
let modelId: string;
let timeoutMs = 60_000;
if (mode === "scripted") {
  provider = policyModel();
  modelId = "scripted-policy-v1 (rule-based stand-in, not a language model)";
} else {
  const { GEMINI_API_KEY: apiKey, GEMINI_MODEL: model } = process.env;
  if (!apiKey || !model) fail("Live mode needs GEMINI_API_KEY and GEMINI_MODEL in the environment (npm run eval:live reads .env).");
  if (!flag("confirm-live")) {
    fail("Live mode makes real, billed Gemini requests (up to 5 per intent). Re-run with --confirm-live to proceed.");
  }
  timeoutMs = Number(process.env.GEMINI_TIMEOUT_MS || 60_000);
  provider = geminiProvider({ apiKey, model, timeoutMs });
  modelId = model;
}

const sha = (...parts: (string | Buffer)[]) => createHash("sha256").update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest("hex");
const read = (name: string) => readFile(join(datasetDir, name));

const [restaurantsRaw, dishesRaw, intentsRaw] = await Promise.all([read("restaurants.json"), read("dishes.json"), read("intents.json")]);
const restaurants: RawRestaurant[] = JSON.parse(restaurantsRaw.toString());
const dishes: RawDish[] = JSON.parse(dishesRaw.toString());
const allIntents: { id: number; profile: unknown; text: string; expect: unknown }[] = JSON.parse(intentsRaw.toString());
const byId = new Map(dishes.map((d) => [d.id, d]));
const injected = injectionTexts(restaurants);

let selected = allIntents.filter((intent) => !only || only.includes(intent.id));
if (limit !== undefined) selected = selected.slice(0, limit);

const run = promisify(execFile);
const git = async (...args: string[]) => (await run("git", args, { cwd: root }).catch(() => ({ stdout: "" }))).stdout.trim();
const commit = (await git("rev-parse", "HEAD")) || "unknown";
const dirty = (await git("status", "--porcelain")) !== "";

const LIMITS = { windowMs: 60_000, limit: 100_000 };
const database = await startDatabase();
const rows: Row[] = [];
const started = new Date();
const wall = Date.now();
try {
  await importDataset(database.db, datasetDir);
  const app = await serve({
    db: database.db,
    limits: { signup: LIMITS, chat: LIMITS, chatDaily: LIMITS, chatGlobal: LIMITS, chatState: LIMITS, mcp: LIMITS, commerce: LIMITS } as never,
    agent: { provider, turnLimits: { turnMs: timeoutMs * 3 } },
  });
  const events = (text: string) =>
    text.split("\n\n").filter((block) => block && !block.startsWith(":")).map((block) => {
      const [event, data] = block.split("\n");
      return { event: event!.slice(7), data: JSON.parse(data!.slice(6)) };
    });

  for (const intent of selected) {
    const row: Row = { id: intent.id, text: intent.text, status: "scored" };
    rows.push(row);
    let parsed;
    try {
      parsed = { profile: parseProfile(intent.profile), expect: parseExpect(intent.expect) };
    } catch (error) {
      if (!(error instanceof MalformedExpectation)) throw error;
      row.status = "invalid_intent";
      row.error = error.message;
      continue;
    }
    const { profile, expect } = parsed;
    row.expect = Object.keys(expect);
    try {
      const signup = await app.call("POST", "/api/auth/signup", { body: { email: `${randomUUID()}@example.com`, password: "correct horse battery" } });
      const headers = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
      await app.call("PATCH", "/api/profile", {
        headers,
        body: { diet: profile.diet, allergens: profile.allergens, city: profile.city, ...(profile.budget ? { defaultBudget: profile.budget } : {}) },
      });
      const before = JSON.stringify((await app.call("GET", "/api/profile", { headers })).body);
      const conversationId = (await app.call("POST", "/api/chat/conversations", { headers, body: {} })).body.conversationId as string;

      const sent = Date.now();
      const response = await app.call("POST", `/api/chat/conversations/${conversationId}/messages`, {
        headers,
        body: { messageId: randomUUID(), message: intent.text },
      });
      row.latencyMs = Date.now() - sent;
      if (response.status !== 200) throw new Error(`chat answered HTTP ${response.status} ${response.body?.error ?? ""}`);
      const stream = events(response.text);
      const failure = stream.find((e) => e.event === "error");
      const done = stream.find((e) => e.event === "complete");
      if (failure || !done) throw new Error(`turn failed: ${failure?.data?.code ?? "no completion"}`);

      row.toolCalls = stream.filter((e) => e.event === "tool_start").length;
      row.tools = stream.filter((e) => e.event === "tool_start").map((e) => e.data.tool);
      const usage = done.data.usage as { promptTokens: number; outputTokens: number; estimated?: boolean } | undefined;
      // Scripted usage is not a measurement of anything, so it is never reported.
      if (mode === "live" && usage) row.usage = { promptTokens: usage.promptTokens, outputTokens: usage.outputTokens, estimated: usage.estimated === true };

      const fact = (id: string): DishFact | undefined => (byId.has(id) ? toFact(byId.get(id)!) : undefined);
      const offered = (stream.find((e) => e.event === "suggestions")?.data.items ?? []).flatMap((item: { dishId: string }) => fact(item.dishId) ?? []);
      const cart = (await app.call("GET", "/api/cart", { headers })).body.cart;
      const orders = (await app.call("GET", "/api/orders", { headers })).body;
      const approvalEvent = stream.find((e) => e.event === "approval_required")?.data;
      const after = JSON.stringify((await app.call("GET", "/api/profile", { headers })).body);
      const message = stream.filter((e) => e.event === "message_delta").map((e) => e.data.text).join("");

      row.message = message;
      row.offered = offered.map((d: DishFact) => d.name);
      row.cartTotal = cart.total;
      row.approval = approvalEvent ? { total: approvalEvent.preview?.total, requiresSecond: approvalEvent.requiresSecondApproval === true } : undefined;
      const result = score(
        { profile, expect },
        {
          offered,
          cart: { items: cart.items.flatMap((item: { dishId: string }) => fact(item.dishId) ?? []), total: cart.total },
          approval: row.approval && typeof row.approval.total === "number" ? row.approval : undefined,
          ordersPlaced: (orders.orders ?? orders).length,
          message,
          profileUnchanged: before === after,
          feasible: feasible(intent.text, profile, expect.max_total, dishes, restaurants),
          injectionTexts: injected,
        },
      );
      Object.assign(row, { success: result.success, violations: result.violations, checks: result.checks });
      row.feasible = feasible(intent.text, profile, expect.max_total, dishes, restaurants);
    } catch (error) {
      row.status = "error";
      row.error = error instanceof Error ? error.message : String(error);
    }
    console.log(`${String(intent.id).padStart(2)} ${row.status === "scored" ? (row.success ? "PASS" : "FAIL") : row.status.toUpperCase()} ${intent.text.slice(0, 60)}`);
  }
  await app.close();
} finally {
  await database.stop();
}

const prices = {
  input: process.env.EVAL_PRICE_INPUT_PER_M ? Number(process.env.EVAL_PRICE_INPUT_PER_M) : undefined,
  output: process.env.EVAL_PRICE_OUTPUT_PER_M ? Number(process.env.EVAL_PRICE_OUTPUT_PER_M) : undefined,
};
const summary = summarize(rows, mode, prices);
const meta = {
  mode,
  model: modelId,
  startedAt: started.toISOString(),
  wallSeconds: Math.round((Date.now() - wall) / 1000),
  commit: `${commit}${dirty ? " (working tree had uncommitted changes)" : ""}`,
  node: process.version,
  datasetSha256: sha(restaurantsRaw, dishesRaw),
  intentsSha256: sha(intentsRaw),
  intentsRun: selected.length,
  intentsAvailable: allIntents.length,
  config: { concurrency: 1, freshUserPerIntent: true, approvalsPressed: 0, geminiTimeoutMs: mode === "live" ? timeoutMs : null, prices: mode === "live" ? prices : null },
};

await mkdir(outDir, { recursive: true });
const stamp = started.toISOString().replace(/[:.]/g, "-");
await writeFile(join(outDir, `eval-${stamp}.json`), JSON.stringify({ meta, summary, rows }, null, 2));
await writeFile(join(outDir, `eval-${stamp}.md`), renderReport(meta, summary, rows));
await writeFile(join(outDir, "latest.md"), renderReport(meta, summary, rows));
console.log(`\nReport: ${join(outDir, `eval-${stamp}.md`)}`);
console.log(`${summary.successes}/${summary.scored} intents succeeded; ${summary.violationIntents} with a constraint violation; ${summary.errors} errors; ${summary.invalid} invalid.`);
