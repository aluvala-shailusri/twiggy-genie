/** One retry for Gemini HTTP 503, inside the provider: no tool is run twice and no turn is restarted. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock, test } from "node:test";
import { ApiError } from "@google/genai";
import { geminiProvider, ProviderError, retryDelayMs } from "../src/agent/provider.js";
import { agentFixture } from "./agent-helpers.js";

const options = { apiKey: "test-key-not-real", model: "gemini-3.8-flash", timeoutMs: 5_000 };
const request = (signal = new AbortController().signal) => ({
  system: "s", contents: [{ role: "user", parts: [{ text: "hi" }] }], tools: [], signal, onText: () => {},
});
const reply = (parts: object[]) =>
  (async function* () {
    yield { candidates: [{ content: { parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } as any;
  })();
const fail = (status: number) => Promise.reject(new ApiError({ status, message: "key test-key-not-real" }));
const noWait = (waits: number[] = []) => async (ms: number) => void waits.push(ms);

/** A model that answers with each step in turn and counts its calls. */
function scripted(steps: (() => Promise<AsyncIterable<any>>)[]) {
  const state = { calls: 0 };
  return { state, models: { generateContentStream: () => steps[state.calls++]!() } };
}

test("a 503 on the first attempt is retried once and the reply is used", async () => {
  const { state, models } = scripted([() => fail(503), async () => reply([{ text: "ok" }])]);
  const waits: number[] = [];
  const result = await geminiProvider(options, models, noWait(waits)).generate(request());
  assert.deepEqual(result.parts, [{ text: "ok" }]);
  assert.equal(state.calls, 2);
  assert.equal(waits.length, 1);
  assert.ok(waits[0]! >= 250 && waits[0]! <= 750, `${waits[0]}`);
});

test("a second 503 ends in a recoverable busy code, after exactly two attempts and no secrets", async () => {
  const { state, models } = scripted([() => fail(503), () => fail(503), () => fail(503)]);
  const spy = mock.method(console, "error", () => {});
  try {
    await assert.rejects(geminiProvider(options, models, noWait()).generate(request()), (error: ProviderError) => {
      assert.equal(error.code, "PROVIDER_BUSY");
      assert.ok(!`${error.message}${error.stack}${spy.mock.calls.map((c) => c.arguments.join(" ")).join(" ")}`.includes("test-key"));
      return true;
    });
  } finally {
    spy.mock.restore();
  }
  assert.equal(state.calls, 2);
});

test("400, 401, 403, 404, 429, 500 and a non-API failure are never retried", async () => {
  const expected: Record<number, string> = { 400: "PROVIDER_ERROR", 401: "PROVIDER_AUTH", 403: "PROVIDER_AUTH", 404: "MODEL_UNAVAILABLE", 429: "PROVIDER_QUOTA", 500: "PROVIDER_ERROR", 0: "PROVIDER_ERROR" };
  const spy = mock.method(console, "error", () => {});
  try {
    for (const [status, code] of Object.entries(expected)) {
      const { state, models } = scripted([() => (Number(status) ? fail(Number(status)) : Promise.reject(new Error("socket")))]);
      await assert.rejects(geminiProvider(options, models, noWait()).generate(request()), (error: ProviderError) => error.code === code, status);
      assert.equal(state.calls, 1, status);
    }
  } finally {
    spy.mock.restore();
  }
});

test("a 503 after part of the reply has arrived is not retried", async () => {
  const { state, models } = scripted([
    async () =>
      (async function* () {
        yield { candidates: [{ content: { parts: [{ text: "Hel" }] } }] } as any;
        throw new ApiError({ status: 503, message: "x" });
      })(),
  ]);
  const spy = mock.method(console, "error", () => {});
  try {
    await assert.rejects(geminiProvider(options, models, noWait()).generate(request()), (error: ProviderError) => error.code === "PROVIDER_BUSY");
  } finally {
    spy.mock.restore();
  }
  assert.equal(state.calls, 1);
});

test("cancelling or timing out during the wait stops the retry", async () => {
  const controller = new AbortController();
  const { state, models } = scripted([() => fail(503), async () => reply([{ text: "late" }])]);
  const cancelDuringWait = async () => controller.abort();
  const spy = mock.method(console, "error", () => {});
  try {
    await assert.rejects(geminiProvider(options, models, cancelDuringWait).generate(request(controller.signal)), (error: ProviderError) => error.code === "ABORTED");
    const slow = scripted([() => fail(503), async () => reply([{ text: "late" }])]);
    await assert.rejects(geminiProvider({ ...options, timeoutMs: 30 }, slow.models).generate(request()), (error: ProviderError) => error.code === "PROVIDER_TIMEOUT");
    assert.equal(slow.state.calls, 1);
  } finally {
    spy.mock.restore();
  }
  assert.equal(state.calls, 1);
});

test("the delay is bounded and grows with the attempt", () => {
  assert.equal(retryDelayMs(0, 0), 250);
  assert.equal(retryDelayMs(0, 0.999), 750);
  assert.equal(retryDelayMs(1, 0.5), 1000);
  assert.equal(retryDelayMs(10, 1), 2000);
});

test("in a turn, a 503 on the call after a tool ran does not run the tool again or change the cart twice", async () => {
  const { state, models } = scripted([
    async () => reply([{ functionCall: { id: randomUUID(), name: "add_to_cart", args: { dishId: "D0001", setQuantity: 1, replaceCart: true } } }]),
    () => fail(503),
    async () => reply([{ text: "NONE" }]),
  ]);
  const fx = await agentFixture({ provider: geminiProvider(options, models, noWait()) });
  const spy = mock.method(console, "error", () => {});
  try {
    const user = await fx.user();
    const turn = await user.send("add D0001", []);
    assert.deepEqual(turn.of("error"), []);
    assert.equal(state.calls, 3, "one model call, the failed one and its retry");
    assert.equal(turn.of("tool_start").length, 1);
    assert.equal(turn.of("tool_result").length, 1);
    const { rows } = await fx.database.db.query("SELECT quantity FROM cart_items");
    assert.deepEqual(rows.map((row) => row.quantity), [1]);
  } finally {
    spy.mock.restore();
    await fx.stop();
  }
});

test("in a turn, two 503s end as PROVIDER_BUSY, with the first tool's change kept once", async () => {
  const { state, models } = scripted([
    async () => reply([{ functionCall: { id: randomUUID(), name: "add_to_cart", args: { dishId: "D0001", setQuantity: 1, replaceCart: true } } }]),
    () => fail(503),
    () => fail(503),
  ]);
  const fx = await agentFixture({ provider: geminiProvider(options, models, noWait()) });
  const spy = mock.method(console, "error", () => {});
  try {
    const user = await fx.user();
    const turn = await user.send("add D0001", []);
    assert.deepEqual(turn.of("error"), [{ code: "PROVIDER_BUSY" }]);
    assert.equal(state.calls, 3);
    assert.equal(turn.of("tool_result").length, 1);
    const { rows } = await fx.database.db.query("SELECT quantity FROM cart_items");
    assert.deepEqual(rows.map((row) => row.quantity), [1]);
  } finally {
    spy.mock.restore();
    await fx.stop();
  }
});
