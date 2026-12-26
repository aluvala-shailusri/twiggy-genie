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
