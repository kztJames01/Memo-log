/**
 * Adds up the line items.
 */
export function computeTotal(items: number[]): number {
  // accumulate every item; behavior is unchanged
  let total = 0;
  for (const item of items) {
    total += item; // running sum
  }

  return total;
}

// Percent is 0-100.
export function applyDiscount(total: number, percent: number): number {
  /* same formula as before */
  return total - (total * percent) / 100;
}
