/**
 * Optional check against the real Gemini API: `npm run live:gemini`. Not part of `npm test`.
 * Exactly two model requests: the real tool declarations, then a made-up search result sent back.
 * No tool runs, no database is used and nothing can be ordered. The key is never printed.
 */
import assert from "node:assert/strict";
import { geminiProvider, type Content } from "../src/agent/provider.js";
import { declarations } from "../src/agent/turn.js";
import { toolList } from "../src/tools/index.js";

const { GEMINI_API_KEY: apiKey, GEMINI_MODEL: model } = process.env;
assert.ok(apiKey && model, "Set GEMINI_API_KEY and GEMINI_MODEL.");

// Generous, to measure the latency rather than to cut it off.
const provider = geminiProvider({ apiKey, model, timeoutMs: 280_000 });
const contents: Content[] = [{ role: "user", parts: [{ text: "Find vegetarian biryani under 300 rupees." }] }];

async function ask(label: string) {
  const started = Date.now();
  const reply = await provider.generate({
    system: "You are a food-ordering assistant. Use the tools. Report only what they return.",
    contents,
    tools: declarations(toolList),
    signal: new AbortController().signal,
    onText() {},
  });
  console.log(`${label}: ${Date.now() - started} ms, finish=${reply.finishReason}`, reply.usage);
  contents.push({ role: "model", parts: reply.parts });
  return reply;
}

const first = await ask("function call");
const call = first.parts.find((part) => part.functionCall)?.functionCall;
assert.ok(call, "the model made no function call");
console.log(call.name, call.args);

contents.push({
  role: "user",
  parts: [{
    functionResponse: {
      id: call.id,
      name: call.name,
      response: {
        result: { restaurants: [{ id: "R001", name: "Test Kitchen", dishes: [{ id: "D0001", name: "Veg Biryani", price: 250 }] }] },
      },
    },
  }],
});
const second = await ask("after the result");
console.log(second.parts.map((part) => part.text ?? "").join("").slice(0, 300));
