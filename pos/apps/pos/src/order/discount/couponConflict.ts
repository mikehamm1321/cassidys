import type { MenuDocument, OrderEditEvent } from '@cassidys/contracts';
import { ApiError } from '../../api';
import type { LocalOrder } from '../../outbox/types';

/** A line change the hub refused only because a coupon on the order would no longer fit. */
export interface CouponConflict {
  /** The coupon codes the hub named, as they are on the order. */
  codes: string[];
  /** Their names from the menu ("$3.00 off an Extra Large pizza"). */
  label: string;
  /** The same change with those coupons taken off first: one batch. */
  retry: OrderEditEvent[];
}

const LINE_EVENTS: ReadonlySet<OrderEditEvent['type']> = new Set([
  'LineAdded',
  'LineChanged',
  'LineVoided',
]);

interface PricingErrorLike {
  code?: unknown;
  path?: unknown;
}

/**
 * Taking off or changing the pizza a coupon needs (the only XL with XL3OFF on) is refused by
 * the hub: "XL3OFF does not apply to anything in this order". When every problem the hub named
 * is a coupon on the order not fitting, and the change touched the food, the cashier is offered
 * to take the coupon off with the change. Nothing is priced here; the hub decides again.
 */
export function couponConflict(
  error: unknown,
  order: LocalOrder,
  events: readonly OrderEditEvent[],
  menu: MenuDocument,
): CouponConflict | undefined {
  if (!(error instanceof ApiError) || error.status !== 422 || error.code !== 'ORDER_NOT_PRICEABLE')
    return undefined;
  if (!events.some((e) => LINE_EVENTS.has(e.type))) return undefined;
  const errors = (error.details as { errors?: unknown } | undefined)?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return undefined;
  const codes: string[] = [];
  for (const raw of errors as PricingErrorLike[]) {
    const index =
      raw.code === 'COUPON_NOT_ELIGIBLE' && typeof raw.path === 'string'
        ? /^couponCodes\.(\d+)$/.exec(raw.path)?.[1]
        : undefined;
    const code = index === undefined ? undefined : order.cart.couponCodes[Number(index)];
    if (code === undefined) return undefined;
    if (!codes.includes(code)) codes.push(code);
  }
  const removing = (code: string) =>
    events.some(
      (e) =>
        e.type === 'AdjustmentRemoved' &&
        e.adjustment.kind === 'COUPON' &&
        e.adjustment.code === code,
    );
  if (codes.some(removing)) return undefined;
  const label = codes
    .map(
      (code) => menu.coupons.find((c) => c.code === code.trim().toUpperCase())?.description ?? code,
    )
    .join(' and ');
  return {
    codes,
    label,
    retry: [
      ...codes.map((code): OrderEditEvent => ({
        type: 'AdjustmentRemoved',
        adjustment: { kind: 'COUPON', code },
      })),
      ...events,
    ],
  };
}
