export function computeTotal(items: number[]): number {
  let total = 0;
  for (const item of items) {
    total += item;
  }
  return total;
}

export function applyDiscount(total: number, percent: number): number {
  return total - (total * percent) / 100;
}
