import { createHash } from "node:crypto";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Collapses whitespace in a declaration header so reformatting (line breaks,
 * trailing commas, spacing inside parentheses) does not look like a signature change.
 */
export function normalizeHeader(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\(\s+/g, "(")
    .replace(/,\s*\)/g, ")")
    .replace(/\s+\)/g, ")");
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}

/**
 * Strips a trailing ` (line:column)` position suffix that Babel appends to messages.
 */
export function stripPositionSuffix(message: string): string {
  return message.replace(/\s*\(\d+:\d+\)\s*$/, "").trim();
}

export function sortedUnique(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Names that occur more than once, sorted. */
export function duplicateNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      dupes.add(name);
    }
    seen.add(name);
  }
  return sortedUnique(dupes);
}
