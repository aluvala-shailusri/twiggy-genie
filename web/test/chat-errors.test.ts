import { expect, test } from "vitest";
import { errorText } from "../src/chat/ChatPage";

const generic = errorText(null);

test("each Gemini failure code has its own message, distinct from the generic one", () => {
  const codes = ["PROVIDER_QUOTA", "PROVIDER_AUTH", "MODEL_UNAVAILABLE", "PROVIDER_TIMEOUT", "PROVIDER_ERROR", "TURN_TIMEOUT"];
  const texts = codes.map(errorText);
  for (const text of texts) expect(text).not.toBe(generic);
  expect(new Set(texts).size).toBe(codes.length);
});

test("existing and unknown codes keep their behaviour", () => {
  expect(errorText("RATE_LIMIT_EXCEEDED")).toContain("too quickly");
  expect(errorText("PERSISTENCE_FAILED")).toContain("couldn’t be saved");
  expect(errorText("INTERNAL_ERROR")).toBe(generic);
  expect(errorText("SOMETHING_NEW")).toBe(generic);
  expect(errorText(null)).toContain("Something went wrong with Genie");
});

test("a busy AI service (PROVIDER_BUSY) shows the exact recoverable message", () => {
  expect(errorText("PROVIDER_BUSY")).toBe(
    "Genie's AI service is temporarily busy. Your request couldn't be completed. Any actions already completed have been retained. Please check your cart before trying again.",
  );
});

test("no error shown to a person quotes an internal code, a stack, SQL or a provider payload", async () => {
  const { REFUSALS, refusalText } = await import("../src/cart/messages");
  const codes = ["PROVIDER_QUOTA", "PROVIDER_AUTH", "MODEL_UNAVAILABLE", "PROVIDER_TIMEOUT", "PROVIDER_BUSY", "PROVIDER_ERROR", "TURN_TIMEOUT", "INTERNAL_ERROR", "MODEL_OUTPUT_REJECTED", "SOMETHING_NEW"];
  const texts = [...codes.map(errorText), errorText(null), ...Object.keys(REFUSALS).map(refusalText), refusalText("SOMETHING_NEW"), refusalText(null)];
  for (const text of texts) {
    expect(text, text).not.toMatch(/[A-Z]{3,}_[A-Z_]+|\bat .*\(|SELECT |INSERT |Error:|stack|undefined|\[object/);
  }
  // Refusals say why, in words.
  expect(refusalText("DIET_BLOCKED")).toMatch(/diet/);
  expect(refusalText("ALLERGEN_BLOCKED")).toMatch(/allergen/);
  expect(refusalText("BUDGET_EXCEEDED")).toMatch(/budget/);
  expect(refusalText("RESTAURANT_CLOSED")).toMatch(/closed/);
});
