import { HttpError, line, number, record, request } from "./http";

export type SafetyDiet = "veg" | "jain" | "eggetarian";

/** The safety policy as the server shows it. `version` is what a save must quote. */
export interface SafetySettings {
  version: number;
  diet: SafetyDiet | null;
  allergens: string[];
  /** Requirements named in conversation that the shop cannot filter for, and the user has not yet accepted. */
  unsupported: string[];
  waived: string[];
  /** Things the assistant could not interpret, which a save answers. */
  unresolved: string[];
  otherLanguagesCovered: boolean;
}

const names = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]).map((s) => line(s, 40) ?? "").filter(Boolean) : null;

export function parseSettings(value: unknown): SafetySettings {
  const raw = record(value);
  const diet = raw?.diet === null ? null : (["veg", "jain", "eggetarian"] as const).find((d) => d === raw?.diet);
  const version = number(raw?.version, 0, 1_000_000_000);
  const allergens = names(raw?.allergens);
  const unsupported = names(raw?.unsupported);
  const waived = names(raw?.waived);
  const unresolved = names(raw?.unresolved);
  if (!raw || diet === undefined || version === null || !Number.isInteger(version) || !allergens || !unsupported || !waived || !unresolved || typeof raw.otherLanguagesCovered !== "boolean") {
    throw new HttpError(200, "BAD_RESPONSE");
  }
  return { version, diet, allergens, unsupported, waived, unresolved, otherLanguagesCovered: raw.otherLanguagesCovered };
}

export const getSafety = async () => parseSettings(record(await request("GET", "/safety-settings"))?.settings);

export interface SafetySave {
  version: number;
  diet: SafetyDiet | null;
  allergens: string[];
  acceptUnchecked: string[];
  confirmRemovals: string[];
  otherLanguagesCovered: boolean;
}

export const putSafety = async (save: SafetySave) => parseSettings(record(await request("PUT", "/safety-settings", save))?.settings);

/** The lists a refusal carries: what the server says would be taken away or is not yet accepted. */
export const listFrom = (error: HttpError, key: string): string[] => names(error.details[key]) ?? [];

/** The newer settings a version conflict carries, if they are well formed. */
export function settingsFrom(error: HttpError): SafetySettings | null {
  try {
    return parseSettings(error.details.settings);
  } catch {
    return null;
  }
}
