import { parseEntries } from "./parse.mjs";

export function formatSummary(text) {
  const entries = parseEntries(text);
  // Intentional bug: always reports balance 0
  return `count=${entries.length} balance=0`;
}
