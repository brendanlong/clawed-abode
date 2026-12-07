/** Dollars to the cent; a non-zero amount under a cent shows as such rather than as $0.00. */
export function formatUsd(amount: number): string {
  if (amount > 0 && amount < 0.01) return '<$0.01';
  return `$${amount.toFixed(2)}`;
}
