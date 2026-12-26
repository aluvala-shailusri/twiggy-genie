/**
 * Personal details the assistant has no use for, taken out of chat messages before they reach the
 * model or the stored history. A best effort by pattern, not a guarantee.
 */
const PATTERNS: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]"],
  [/\b((?:my |delivery )?address\s*(?:is|:)|deliver (?:it |this |that )?to|send (?:it |this )?to|i live (?:at|in))\s+[^.;!?\n]+/gi, "$1 [address]"],
  [/\b(pin ?(?:code)?\s*(?:is|:)?)\s*\d{3} ?\d{3}\b/gi, "$1 [postcode]"],
  // Not after a letter, digit or hyphen, so that parts of IDs are left alone.
  [/(?<![\w-])(?:\+?91[ -]?)?[6-9]\d{4}[ -]?\d{5}(?![\w-])/g, "[phone]"],
  [/\+\d[\d -]{7,14}\d/g, "[phone]"],
];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function minimize(message: string, savedAddress?: string | null) {
  const own = savedAddress?.trim();
  const text = own && own.length >= 6 ? message.replace(new RegExp(escape(own), "gi"), "[address]") : message;
  return PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}
