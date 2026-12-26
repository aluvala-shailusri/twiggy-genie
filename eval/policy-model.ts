/**
 * A deterministic stand-in for Gemini, for validating the evaluation harness without paid calls.
 *
 * It is a fixed rule set, not a language model: it picks a tool from keywords in the user's message,
 * then follows the same search, add, preview path a model would. Whatever it does, the real server
 * code runs: tool schemas, the intent reader, restrictions, the shop's policy, approvals. Its numbers say
 * that the harness and the server pipeline work. They say nothing about how well Gemini understands
 * people, so scripted reports are labelled and kept apart from live ones.
 */
import { randomUUID } from "node:crypto";
import type { ModelProvider, ModelReply, ModelRequest, Part } from "../src/agent/provider.js";

const reply = (parts: Part[]): ModelReply => ({ parts, finishReason: "STOP", usage: { promptTokens: 0, outputTokens: 0, estimated: true } });
const say = (text: string) => reply([{ text }]);
const call = (name: string, args: Record<string, unknown>) => reply([{ functionCall: { id: randomUUID(), name, args } }]);

const WORD_NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };

/** Search arguments for what the message names. Diet, allergies and prices are left to the server. */
export function searchFor(text: string): Record<string, unknown> {
  const t = text.toLowerCase();
  const args: Record<string, unknown> = {};
  const dish = /(prawn curry|chicken biryani|paneer biryani|egg fried rice)/.exec(t)?.[1];
  if (dish) args.q = dish;
  if (/\bdessert\b/.test(t)) args.cuisine = "Desserts";
  if (/\bchinese\b/.test(t)) args.cuisine = "Chinese";
  const restaurant = /\bfrom ([a-z ]+ \d+)\b/.exec(t)?.[1];
  if (restaurant) args.restaurantName = restaurant;
  if (/\blight\b/.test(t)) args.healthy = true;
  return args;
}

const quantityOf = (text: string) => {
  const t = text.toLowerCase();
  const digits = /\b(\d{1,2})\b(?!\s*(?:minutes|min|rupees))/.exec(t.replace(/under\s*₹?\s*\d+/g, ""))?.[1];
  if (digits) return Math.min(Number(digits), 50);
  const word = /\bfor (one|two|three|four|five)\b/.exec(t)?.[1];
  return word ? WORD_NUMBERS[word]! : 1;
};

const WANTS_ORDER = /\b(order|get me|i want|place)\b|\bfor (?:two|three|four|five)\b/;
/** Too little to search on. */
const VAGUE = /^(?:something nice|make it (?:two|\d+)|surprise me)[.!?]*$/;

export function policyModel(): ModelProvider {
  return {
    async generate({ contents }: ModelRequest) {
      // This turn: everything after the user's own message.
      let start = contents.length - 1;
      while (start > 0 && contents[start]!.parts?.some((part) => part.functionResponse)) start--;
      while (start > 0 && !(contents[start]!.role === "user" && contents[start]!.parts?.some((part) => part.text))) start--;
      const text = contents[start]?.parts?.map((part) => part.text ?? "").join("").trim() ?? "";
      const steps = contents.slice(start + 1);
      const responses = steps.flatMap((step) => step.parts?.filter((part) => part.functionResponse).map((part) => part.functionResponse!) ?? []);

      if (!responses.length) {
        if (VAGUE.test(text.toLowerCase())) return say("ASK_DISH");
        return call("search_restaurants", searchFor(text));
      }
      const last = responses.at(-1)!;
      const result = ((last.response as any)?.result ?? {}) as Record<string, any>;
      if (last.name === "search_restaurants" && WANTS_ORDER.test(text.toLowerCase())) {
        const first = result.shown?.[0]?.dishId as string | undefined;
        return first ? call("add_to_cart", { dishId: first, quantity: quantityOf(text) }) : say("NONE");
      }
      if (last.name === "add_to_cart" && !(last.response as any)?.error) return call("preview_order", {});
      return say("NONE");
    },
  };
}
