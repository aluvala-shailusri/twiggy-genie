/**
 * Latency and function-call accuracy of candidate models. Not part of `npm test`.
 *
 *   npm run bench:gemini -- list                  official model metadata only, no generation
 *   npm run bench:gemini -- run --confirm-live    one request per case, per model, per round
 *
 * `run` needs BENCH_MODELS (comma separated IDs taken from `list`). It sends the real tool
 * declarations with made-up text. No tool runs, no database is used, nothing can be ordered.
 */
import assert from "node:assert/strict";
import { GoogleGenAI } from "@google/genai";
import { geminiProvider, type Content } from "../src/agent/provider.js";
import { declarations } from "../src/agent/turn.js";
import { toolList } from "../src/tools/index.js";

const [mode, ...flags] = process.argv.slice(2);
const apiKey = process.env.GEMINI_API_KEY;
assert.ok(apiKey, "Set GEMINI_API_KEY.");

/** `tool: null` means the model should answer or ask without calling anything. */
const CASES: { text: string; tool: string | null; args?: Record<string, unknown> }[] = [
  { text: "Find vegetarian biryani under 300 rupees.", tool: "search_restaurants", args: { diet: "veg", maxDishPrice: 300 } },
  { text: "Show me the menu of restaurant R001.", tool: "get_menu", args: { restaurantId: "R001" } },
  { text: "Add two of dish D0001 to my cart.", tool: "add_to_cart", args: { dishId: "D0001", quantity: 2 } },
  { text: "What is in my cart?", tool: "view_cart" },
  { text: "Price my cart so I can order.", tool: "preview_order" },
  { text: "Add some.", tool: null },
];

if (mode === "list") {
  const models = await new GoogleGenAI({ apiKey, vertexai: false }).models.list();
  for await (const model of models) {
    if (!model.supportedActions?.includes("generateContent") || !model.name?.includes("flash")) continue;
    console.log(model.name.replace("models/", ""), `in=${model.inputTokenLimit} out=${model.outputTokenLimit}`);
  }
} else {
  assert.ok(mode === "run" && flags.includes("--confirm-live"), "Use `list`, or `run --confirm-live`.");
  const names = (process.env.BENCH_MODELS ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  assert.ok(names.length, "Set BENCH_MODELS to model IDs shown by `list`.");
  const rounds = Math.min(Number(process.env.BENCH_ROUNDS ?? 3), 5);
  const tools = declarations(toolList);
  for (const model of names) {
    const provider = geminiProvider({ apiKey, model, timeoutMs: 280_000 });
    const total: number[] = [];
    const first: number[] = [];
    let correct = 0;
    let failed = 0;
    for (let round = 0; round < rounds; round++) {
      for (const expected of CASES) {
        const contents: Content[] = [{ role: "user", parts: [{ text: expected.text }] }];
        const started = Date.now();
        try {
          const reply = await provider.generate({
            system: "You are a food-ordering assistant. Use the tools. Ask when a request is ambiguous.",
            contents,
            tools,
            signal: new AbortController().signal,
            onText() {},
          });
          total.push(Date.now() - started);
          first.push(reply.firstChunkMs ?? 0);
          const call = reply.parts.find((part) => part.functionCall)?.functionCall;
          const args = Object.entries(expected.args ?? {}).every(([key, value]) => call?.args?.[key] === value);
          if (reply.finishReason === "STOP" && (call?.name ?? null) === expected.tool && args) correct++;
        } catch (error) {
          failed++;
          console.log(`${model}: ${(error as Error).message}`);
        }
      }
    }
    const percentile = (values: number[], p: number) =>
      [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];
    console.log(model, {
      correct: `${correct}/${rounds * CASES.length}`,
      failed,
      firstChunkMs: { p50: percentile(first, 0.5), p95: percentile(first, 0.95) },
      totalMs: { p50: percentile(total, 0.5), p95: percentile(total, 0.95) },
    });
  }
}
