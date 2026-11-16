/**
 * Money display for the builder. Integer cents in, text out; no floating point
 * anywhere (BLUEPRINT §4). The builder never computes a price: every number it
 * formats came back from POST /v1/orders/quote or is a menu add-on shown for
 * orientation only. The one formatter is the shared one (`money` in order/menuView).
 */
import { cents as toCents, formatCents as shared } from '@cassidys/domain';
export { money as formatCents } from '../order/menuView';

/** "+$3.10" for an add-on; empty for a free option. */
export function formatAddOn(cents: number): string {
  return cents > 0 ? shared(toCents(cents), { showSign: true }) : '';
}
