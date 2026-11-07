/**
 * Money display for the builder. Integer cents in, text out; no floating point
 * anywhere (BLUEPRINT §4). The builder never computes a price: every number it
 * formats came back from POST /v1/orders/quote or is a menu add-on shown for
 * orientation only.
 */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.trunc(abs / 100);
  const remainder = String(abs % 100).padStart(2, '0');
  return `${sign}$${dollars}.${remainder}`;
}

/** "+$3.10" for an add-on; empty for a free option. */
export function formatAddOn(cents: number): string {
  return cents > 0 ? `+${formatCents(cents)}` : '';
}
