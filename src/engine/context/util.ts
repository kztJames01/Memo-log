/** Locale-independent code-unit comparison so ordering never depends on ICU data. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortStrings(values: Iterable<string>): string[] {
  return Array.from(values).sort(compareStrings);
}

export function uniqueSorted(values: Iterable<string>): string[] {
  return sortStrings(new Set(values));
}

export function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
