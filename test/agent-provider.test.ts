import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { ApiError, type GenerateContentParameters } from "@google/genai";
import { geminiProvider, ProviderError } from "../src/agent/provider.js";

const request = (signal = new AbortController().signal, onText: (t: string) => void = () => {}) => ({
  system: "s",
  contents: [{ role: "user", parts: [{ text: "hi" }] }],
  tools: [],
  signal,
  onText,
});
const options = { apiKey: "test-key-not-real", model: "gemini-3.8-flash", timeoutMs: 50 };

test("streams text, keeps signed parts apart, counts thinking tokens and bounds the request", async () => {
  let params!: GenerateContentParameters;
  const provider = geminiProvider(options, {
    async generateContentStream(sentParams) {
      params = sentParams;
      const chunk = (parts: object[], more: object = {}) => ({ candidates: [{ content: { parts }, ...more }] });
      return (async function* () {
        yield chunk([{ text: "Hel" }]) as any;
        yield chunk([{ text: "lo" }]) as any;
        yield {
          ...chunk([{ functionCall: { name: "view_cart", args: {} }, thoughtSignature: "sig" }], { finishReason: "STOP" }),
          usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, thoughtsTokenCount: 4 },
        } as any;
      })();
    },
  });
  const seen: string[] = [];
  const reply = await provider.generate(request(undefined, (t) => seen.push(t)));
  assert.deepEqual(seen, ["Hel", "lo"]);
  assert.deepEqual(reply.parts, [{ text: "Hello" }, { functionCall: { name: "view_cart", args: {} }, thoughtSignature: "sig" }]);
  assert.deepEqual([reply.finishReason, reply.usage], ["STOP", { promptTokens: 7, outputTokens: 7 }]);
  assert.equal(params.model, "gemini-3.8-flash");
  assert.equal(params.config!.maxOutputTokens, 2048);
  assert.deepEqual(params.config!.httpOptions, { retryOptions: { attempts: 1 } });
});

test("errors become codes without the SDK's message", async () => {
  for (const [status, code] of [
    [429, "PROVIDER_QUOTA"],
    [403, "PROVIDER_AUTH"],
    [404, "MODEL_UNAVAILABLE"],
    [500, "PROVIDER_ERROR"],
  ] as const) {
    const provider = geminiProvider(options, {
      generateContentStream: async () => {
        throw new ApiError({ status, message: "key test-key-not-real" });
      },
    });
    const logged: string[] = [];
    const spy = mock.method(console, "error", (...args: unknown[]) => void logged.push(args.join(" ")));
    try {
      await assert.rejects(provider.generate(request()), (error: ProviderError) => {
        assert.equal(error.code, code);
        assert.ok(!`${error.message}${error.stack}`.includes("test-key"));
        return true;
      });
    } finally {
      spy.mock.restore();
    }
    // The log carries the code and status and nothing from the SDK message.
    assert.deepEqual(logged, [`Gemini request failed: ${code} (HTTP ${status})`]);
  }
});

test("a slow reply times out and a caller's abort is reported as such", async () => {
  const hanging = geminiProvider(options, {
    generateContentStream: ({ config }) =>
      new Promise((_, reject) => {
        const signal = config!.abortSignal!;
        const fail = () => reject(new Error("aborted"));
        if (signal.aborted) fail();
        signal.addEventListener("abort", fail);
      }),
  });
  // AbortSignal.timeout does not keep the process alive by itself.
  const keep = setInterval(() => {}, 10);
  try {
    await assert.rejects(hanging.generate(request()), { code: "PROVIDER_TIMEOUT" });
    await assert.rejects(hanging.generate(request(AbortSignal.abort())), { code: "ABORTED" });
  } finally {
    clearInterval(keep);
  }
});

test("a stream that ends without a finish reason reports none, and one that breaks is an error", async () => {
  const chunk = { candidates: [{ content: { parts: [{ functionCall: { name: "view_cart", args: {} } }] } }] };
  const ended = geminiProvider(options, {
    generateContentStream: async () =>
      (async function* () {
        yield chunk as any;
      })(),
  });
  assert.equal((await ended.generate(request())).finishReason, undefined);

  const broken = geminiProvider(options, {
    generateContentStream: async () =>
      (async function* () {
        yield chunk as any;
        throw new Error("socket closed");
      })(),
  });
  await assert.rejects(broken.generate(request()), { code: "PROVIDER_ERROR" });
});

test("output counted only in the total is not lost", async () => {
  const provider = geminiProvider(options, {
    generateContentStream: async () =>
      (async function* () {
        yield {
          candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 1, totalTokenCount: 30 },
        } as any;
      })(),
  });
  assert.deepEqual((await provider.generate(request())).usage, { promptTokens: 7, outputTokens: 23 });
});
