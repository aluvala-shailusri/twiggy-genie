/** The model behind the assistant. Nothing outside this file knows about the Gemini SDK. */
import {
  ApiError,
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type FunctionDeclaration,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type Part,
} from "@google/genai";

export type { Content, FunctionDeclaration, Part };

export interface Usage {
  promptTokens: number;
  /** Includes thinking tokens, which are billed as output. */
  outputTokens: number;
  /** Set when any of it is the server's own estimate, not what the provider reported. */
  estimated?: boolean;
}

export interface ModelRequest {
  system: string;
  contents: Content[];
  tools: FunctionDeclaration[];
  signal: AbortSignal;
  /** Bound for this call, when the turn's token budget allows less than the provider's own. */
  maxOutputTokens?: number;
  onText: (delta: string) => void;
}

export interface ModelReply {
  /** As received, so that thought signatures go back unchanged. */
  parts: Part[];
  finishReason?: string;
  usage: Usage;
  /** Time to the first piece of the reply. */
  firstChunkMs?: number;
}

export interface ModelProvider {
  generate(request: ModelRequest): Promise<ModelReply>;
}

export type ProviderCode =
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_QUOTA"
  | "PROVIDER_AUTH"
  | "MODEL_UNAVAILABLE"
  | "PROVIDER_BUSY"
  | "PROVIDER_ERROR"
  | "ABORTED";

/** Carries a code only: SDK error messages can quote the request. */
export class ProviderError extends Error {
  override name = "ProviderError";
  constructor(readonly code: ProviderCode) {
    super(code);
  }
}

const STATUS_CODES: Record<number, ProviderCode> = {
  401: "PROVIDER_AUTH",
  403: "PROVIDER_AUTH",
  404: "MODEL_UNAVAILABLE",
  429: "PROVIDER_QUOTA",
  504: "PROVIDER_TIMEOUT",
};

/** One extra attempt, for HTTP 503 only, and only before any of the reply has arrived. */
const RETRY_BASE_MS = 500;
const RETRY_CAP_MS = 2_000;
export const retryDelayMs = (attempt: number, random = Math.random()) =>
  Math.min(RETRY_CAP_MS, Math.round(RETRY_BASE_MS * 2 ** attempt * (0.5 + random)));

/** Resolves early when `signal` aborts; the caller checks why. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });

type StreamingModels = {
  generateContentStream(params: GenerateContentParameters): Promise<AsyncIterable<GenerateContentResponse>>;
};

export interface GeminiOptions {
  apiKey: string;
  /** Used exactly as given. There is no fallback to another model. */
  model: string;
  timeoutMs?: number;
  maxOutputTokens?: number;
}

export function geminiProvider(
  { apiKey, model, timeoutMs = 60_000, maxOutputTokens = 2048 }: GeminiOptions,
  models: StreamingModels = new GoogleGenAI({ apiKey, vertexai: false }).models,
  wait: typeof pause = pause,
): ModelProvider {
  return {
    async generate({ system, contents, tools, signal, onText, maxOutputTokens: bound }) {
      const started = Date.now();
      let firstChunkMs: number | undefined;
      const timeout = AbortSignal.timeout(timeoutMs);
      const parts: Part[] = [];
      const usage: Usage = { promptTokens: 0, outputTokens: 0 };
      let finishReason: string | undefined;
      for (let attempt = 0; ; attempt++) {
        try {
          const stream = await models.generateContentStream({
            model,
            contents,
            config: {
              systemInstruction: system,
              tools: [{ functionDeclarations: tools }],
              maxOutputTokens: Math.min(maxOutputTokens, bound ?? maxOutputTokens),
              // Gemini 3 thinking counts against the output bound.
              ...(model.startsWith("gemini-3") ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
              abortSignal: AbortSignal.any([signal, timeout]),
              // The SDK makes one attempt; the single 503 retry below is ours, so it stays inside this call's timeout.
              httpOptions: { retryOptions: { attempts: 1 } },
            },
          });
          for await (const chunk of stream) {
            firstChunkMs ??= Date.now() - started;
            const candidate = chunk.candidates?.[0];
            for (const part of candidate?.content?.parts ?? []) {
              appendPart(parts, part);
              if (part.text && !part.thought) onText(part.text);
            }
            finishReason = candidate?.finishReason ?? (chunk.promptFeedback?.blockReason ? "BLOCKED" : finishReason);
            const meta = chunk.usageMetadata;
            if (meta) {
              usage.promptTokens = meta.promptTokenCount ?? 0;
              usage.outputTokens = Math.max(
                (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
                // In case output is counted under a name not read here.
                (meta.totalTokenCount ?? 0) - usage.promptTokens,
                0,
              );
            }
          }
          break;
        } catch (error) {
          if (signal.aborted) throw new ProviderError("ABORTED");
          if (timeout.aborted) throw new ProviderError("PROVIDER_TIMEOUT");
          const status = error instanceof ApiError ? error.status : 0;
          // Nothing of the reply was received, so nothing was shown or recorded twice. Tools run only after a reply.
          if (status === 503 && attempt === 0 && firstChunkMs === undefined) {
            console.error("Gemini request failed: HTTP 503, retrying once");
            const both = AbortSignal.any([signal, timeout]);
            await wait(retryDelayMs(attempt), both);
            if (signal.aborted) throw new ProviderError("ABORTED");
            if (timeout.aborted) throw new ProviderError("PROVIDER_TIMEOUT");
            continue;
          }
          const code = status === 503 ? "PROVIDER_BUSY" : (STATUS_CODES[status] ?? "PROVIDER_ERROR");
          // Code and status only: SDK messages can quote the request or the key.
          console.error(`Gemini request failed: ${code} (HTTP ${status || "none"})`);
          throw new ProviderError(code);
        }
      }
      // A stream can end quietly when it is aborted.
      if (signal.aborted) throw new ProviderError("ABORTED");
      if (timeout.aborted) throw new ProviderError("PROVIDER_TIMEOUT");
      return { parts, finishReason, usage, firstChunkMs };
    },
  };
}

const isPlainText = (part: Part) =>
  typeof part.text === "string" && !part.thought && !part.thoughtSignature && !part.functionCall;

/** Joins streamed text fragments. Signed parts are never merged. */
function appendPart(parts: Part[], part: Part) {
  const last = parts.at(-1);
  if (last && isPlainText(last) && isPlainText(part)) parts[parts.length - 1] = { text: last.text! + part.text! };
  else parts.push(part);
}
