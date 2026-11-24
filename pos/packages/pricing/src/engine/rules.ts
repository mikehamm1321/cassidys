import type {
  Adjustment,
  DayOfWeek,
  Fee,
  MenuDocument,
  PricedLine,
  PricingContext,
} from '@cassidys/contracts';
import { cents, percentOf } from '@cassidys/domain';
import type { ErrorCollector } from './errors';
import { inDailyWindow, inTimeWindow, previousDay, type LocalParts } from './time';

/** A time-based price for one variant (BLUEPRINT §9.9). */
export interface PriceOverride {
  priceCents: number;
  ruleName: string;
}
export type PriceOverrides = ReadonlyMap<string, PriceOverride>;

export const overrideKey = (itemId: string, variantId: string): string => `${itemId}/${variantId}`;

/**
 * Active price-rule overrides at the quote's local day/time and channel.
 * When several rules hit the same variant the lowest price wins, so the
 * result never depends on rule order.
 */
export function activePriceOverrides(
  menu: MenuDocument,
  ctx: PricingContext,
  local: LocalParts,
): PriceOverrides {
  const overrides = new Map<string, PriceOverride>();
  for (const rule of menu.priceRules) {
    if (!rule.active) continue;
    if (!inDailyWindow(local, rule.days, rule.startTime, rule.endTime)) continue;
    if (rule.channels !== undefined && !rule.channels.includes(ctx.channel)) continue;
    for (const o of rule.overrides) {
      const key = overrideKey(o.itemId, o.variantId);
      const current = overrides.get(key);
      if (current === undefined || o.priceCents < current.priceCents) {
        overrides.set(key, { priceCents: o.priceCents, ruleName: rule.name });
      }
    }
  }
  return overrides;
}

/**
 * Store hours (BLUEPRINT §9.2 step 1). Asked for the channels that are refused when the
 * shop is closed (`refusesWhenClosed`); the counter is never blocked. No hours in the
 * document means no restriction. A day with no ranges is closed. A range whose close is before
 * its open runs past midnight and still counts in the small hours of the
 * next day (Sat 11:00–01:00 covers Sunday 00:30).
 */
export function isStoreOpen(hours: MenuDocument['hours'], local: LocalParts): boolean {
  if (Object.keys(hours).length === 0) return true;
  const today = hours[local.day] ?? [];
  // A range that runs past midnight covers today only from its opening on: the small hours
  // of today belong to yesterday's range (below), not to tonight's.
  if (
    today.some((r) =>
      r.close < r.open ? local.time >= r.open : inTimeWindow(local.time, r.open, r.close),
    )
  )
    return true;
  const spill = hours[previousDay(local.day)] ?? [];
  return spill.some((r) => r.close < r.open && local.time < r.close);
}

const DAY_NAMES: Record<DayOfWeek, string> = {
  MON: 'Monday',
  TUE: 'Tuesday',
  WED: 'Wednesday',
  THU: 'Thursday',
  FRI: 'Friday',
  SAT: 'Saturday',
  SUN: 'Sunday',
};

export function describeHours(hours: MenuDocument['hours'], day: DayOfWeek): string {
  const ranges = hours[day] ?? [];
  if (ranges.length === 0) return `closed on ${DAY_NAMES[day]}`;
  return `open ${ranges.map((r) => `${r.open}–${r.close}`).join(' and ')}`;
}

/**
 * What the delivery fee's line reads on the order screen, the receipt and the driver's
 * receipt (owner, 2026-11-23: the area's name is not on it). Words for people only: code
 * tells a delivery fee by `kind: 'DELIVERY'`, never by this text.
 */
const DELIVERY_FEE_LABEL = 'Delivery fee';
const DELIVERY_FEE_LABEL_WAIVED = 'Delivery fee (waived)';

/**
 * Stage 7 of §9.2: delivery fee by zone (with minimum), optionally waived by
 * a FREE_DELIVERY coupon, and the service fee policy (Q-17). Fees are
 * computed on the post-discount net so a waived fee shows what it saved.
 * The zone's name is in the "needs at least" message, not on the fee's line.
 */
export function computeFees(
  menu: MenuDocument,
  ctx: PricingContext,
  lines: readonly PricedLine[],
  adjustments: Adjustment[],
  waiveDeliveryFee: boolean,
  errors: ErrorCollector,
): Fee[] {
  const fees: Fee[] = [];
  const net = lines.reduce((s, l) => s + l.taxableCents, 0);
  const feeTaxCategory = menu.delivery.taxCategoryId ?? menu.taxCategories[0]?.id;

  if (ctx.fulfillmentType === 'DELIVERY') {
    const zone =
      ctx.deliveryZoneId === undefined
        ? undefined
        : menu.delivery.zones.find((z) => z.id === ctx.deliveryZoneId && z.active);
    if (zone === undefined) {
      errors.add(
        'OUT_OF_ZONE',
        ctx.deliveryZoneId === undefined
          ? 'Delivery needs a delivery zone (address lookup picks it)'
          : `"${ctx.deliveryZoneId}" is not a delivery zone we serve`,
        {
          path: 'context.deliveryZoneId',
          suggestions: menu.delivery.zones.filter((z) => z.active).map((z) => z.id),
        },
      );
    } else {
      if (net < zone.minimumSubtotalCents) {
        errors.add(
          'BELOW_DELIVERY_MINIMUM',
          `Delivery to ${zone.name} needs at least $${(zone.minimumSubtotalCents / 100).toFixed(2)} of food (currently $${(net / 100).toFixed(2)})`,
          { path: 'context.deliveryZoneId' },
        );
      }
      if (waiveDeliveryFee) {
        for (const a of adjustments) {
          if (a.cents === 0 && a.label.endsWith('(applies to the delivery fee)')) {
            a.label = a.label.replace(
              ' (applies to the delivery fee)',
              ` (saved $${(zone.feeCents / 100).toFixed(2)})`,
            );
          }
        }
        fees.push({
          kind: 'DELIVERY',
          label: DELIVERY_FEE_LABEL_WAIVED,
          cents: 0,
          taxable: false,
        });
      } else {
        fees.push({
          kind: 'DELIVERY',
          label: DELIVERY_FEE_LABEL,
          cents: zone.feeCents,
          taxable: menu.delivery.feeTaxable,
          ...(menu.delivery.feeTaxable && feeTaxCategory !== undefined
            ? { taxCategoryId: feeTaxCategory }
            : {}),
        });
      }
    }
  }

  if (menu.policies.serviceFeeBps > 0 && net > 0) {
    fees.push({
      kind: 'SERVICE',
      label: `Service fee (${(menu.policies.serviceFeeBps / 100).toFixed(2)}%)`,
      cents: percentOf(cents(net), menu.policies.serviceFeeBps, 'HALF_UP'),
      taxable: false,
    });
  }
  return fees;
}
