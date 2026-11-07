import type {
  Adjustment,
  Cart,
  ItemSelector,
  MenuCoupon,
  PricedLine,
  PricingContext,
} from '@cassidys/contracts';
import {
  allocate,
  allocateByAmounts,
  cents,
  negate,
  percentOf,
  type Cents,
} from '@cassidys/domain';
import { applyDiscountToLines } from './discounts';
import { similarNames, type ErrorCollector } from './errors';
import type { MenuIndex } from './menu-index';
import { inDailyWindow, localParts } from './time';
import type { ResolvedLine } from './validate';

export interface CouponStageResult {
  adjustments: Adjustment[];
  warnings: string[];
  /** A FREE_DELIVERY coupon applied; the fee stage (M2-T11) waives the delivery fee. */
  waiveDeliveryFee: boolean;
}

/** A line's share of the order that a coupon may still discount. */
interface Candidate {
  line: PricedLine;
  resolved: ResolvedLine;
}

/**
 * Stage 6 of BLUEPRINT §9.2 (§9.7, Q-05). Automatic line deals first, then
 * the codes the customer gave, then a manual discount. Lines inside a combo
 * are never discounted again. Under the default stacking policy a line that
 * an automatic deal already discounted is skipped by order coupons, and only
 * one non-stackable code is accepted.
 */
export function applyCoupons(
  cart: Cart,
  resolved: readonly ResolvedLine[],
  lines: PricedLine[],
  index: MenuIndex,
  ctx: PricingContext,
  errors: ErrorCollector,
): CouponStageResult {
  const policies = index.menu.policies;
  const local = localParts(ctx.at, ctx.timeZone);
  const adjustments: Adjustment[] = [];
  const warnings: string[] = [];
  let waiveDeliveryFee = false;

  const byLineId = new Map(lines.map((l) => [l.lineId, l]));
  const candidates: Candidate[] = [];
  for (const r of resolved) {
    if (r.line.combo !== undefined) continue; // combo lines are never discounted again
    const line = byLineId.get(r.lineId);
    if (line !== undefined) candidates.push({ resolved: r, line });
  }
  const discountedByAutoDeal = new Set<string>();

  // "Orders over $25" means the order subtotal before any discount.
  const grossSubtotal = lines.reduce((s, l) => s + l.extendedCents, 0);

  const eligibility = (coupon: MenuCoupon): string | undefined => {
    if (!coupon.active) return `${coupon.code} is no longer active`;
    if (coupon.channels !== undefined && !coupon.channels.includes(ctx.channel)) {
      return `${coupon.code} cannot be used via ${ctx.channel}`;
    }
    if (
      coupon.fulfillmentTypes !== undefined &&
      !coupon.fulfillmentTypes.includes(ctx.fulfillmentType)
    ) {
      return `${coupon.code} is only for ${coupon.fulfillmentTypes.map((f) => f.toLowerCase().replace('_', '-')).join(' or ')} orders`;
    }
    if (!inDailyWindow(local, coupon.days, coupon.startTime, coupon.endTime)) {
      return `${coupon.code} is not valid on ${local.day} at ${local.time}`;
    }
    if (coupon.firstOrderOnly && !ctx.isFirstOrder)
      return `${coupon.code} is for first orders only`;
    if (grossSubtotal < coupon.minSubtotalCents) {
      return `${coupon.code} needs a subtotal of at least $${(coupon.minSubtotalCents / 100).toFixed(2)}`;
    }
    return undefined;
  };

  const windowState = (coupon: MenuCoupon): 'ok' | 'expired' | 'not_yet' => {
    if (coupon.endDate !== undefined && local.date > coupon.endDate) return 'expired';
    if (coupon.startDate !== undefined && local.date < coupon.startDate) return 'not_yet';
    return 'ok';
  };

  const eligibleLines = (coupon: MenuCoupon, skipAutoDiscounted: boolean): Candidate[] =>
    candidates.filter(
      (c) =>
        c.line.taxableCents > 0 &&
        matches(coupon.appliesTo, c, true) &&
        !matches(coupon.excludes, c, false) &&
        !(skipAutoDiscounted && discountedByAutoDeal.has(c.line.lineId)),
    );

  // ---- automatic line deals --------------------------------------------------
  if (policies.couponStacking !== 'NONE') {
    for (const coupon of index.menu.coupons) {
      if (!coupon.automatic || windowState(coupon) !== 'ok' || eligibility(coupon) !== undefined)
        continue;
      const outcome = computeDiscount(coupon, eligibleLines(coupon, false));
      if (outcome.kind === 'discount' && outcome.total > 0) {
        const adjustment = toAdjustment(coupon, 'AUTOMATIC_DEAL', outcome);
        applyDiscountToLines(lines, adjustment, outcome.perLine);
        adjustments.push(adjustment);
        for (const id of adjustment.lineIds) discountedByAutoDeal.add(id);
      } else if (outcome.kind === 'free_delivery') {
        waiveDeliveryFee = true;
        adjustments.push(freeDeliveryAdjustment(coupon, 'AUTOMATIC_DEAL'));
      }
    }
  }

  // ---- entered codes -----------------------------------------------------------
  const seen = new Set<string>();
  const accepted: MenuCoupon[] = [];
  cart.couponCodes.forEach((raw, i) => {
    const code = raw.trim().toUpperCase();
    if (seen.has(code)) return;
    seen.add(code);
    const path = `couponCodes.${i}`;
    const coupon = index.couponsByCode.get(code);
    if (coupon === undefined || coupon.automatic) {
      errors.add('COUPON_UNKNOWN', `"${raw}" is not a coupon we recognise`, {
        path,
        suggestions: similarNames(
          code,
          [...index.couponsByCode.keys()].filter((c) => !index.couponsByCode.get(c)?.automatic),
        ),
      });
      return;
    }
    const state = windowState(coupon);
    if (state === 'expired') {
      errors.add('COUPON_EXPIRED', `${coupon.code} expired on ${coupon.endDate ?? ''}`, { path });
      return;
    }
    if (state === 'not_yet') {
      errors.add('COUPON_NOT_ELIGIBLE', `${coupon.code} starts on ${coupon.startDate ?? ''}`, {
        path,
      });
      return;
    }
    const why = eligibility(coupon);
    if (why !== undefined) {
      errors.add('COUPON_NOT_ELIGIBLE', why, { path });
      return;
    }
    // Stacking (Q-05).
    if (accepted.length > 0) {
      const policy = policies.couponStacking;
      const allStackable = coupon.stackable && accepted.every((c) => c.stackable);
      if (policy === 'NONE' || (policy === 'ONE_ORDER_COUPON_PLUS_LINE_DEALS' && !allStackable)) {
        errors.add(
          'COUPON_STACKING',
          `${coupon.code} cannot be combined with ${accepted.map((c) => c.code).join(', ')}; use one of them`,
          { path },
        );
        return;
      }
    }
    const skipAuto = policies.couponStacking === 'ONE_ORDER_COUPON_PLUS_LINE_DEALS';
    const outcome = computeDiscount(coupon, eligibleLines(coupon, skipAuto));
    if (outcome.kind === 'free_delivery') {
      waiveDeliveryFee = true;
      adjustments.push(freeDeliveryAdjustment(coupon, 'COUPON'));
      accepted.push(coupon);
      return;
    }
    if (outcome.kind === 'ineligible') {
      errors.add('COUPON_NOT_ELIGIBLE', outcome.reason, { path });
      return;
    }
    if (outcome.total <= 0) {
      errors.add('COUPON_NOT_ELIGIBLE', `${coupon.code} does not apply to anything in this order`, {
        path,
      });
      return;
    }
    const adjustment = toAdjustment(coupon, 'COUPON', outcome);
    applyDiscountToLines(lines, adjustment, outcome.perLine);
    adjustments.push(adjustment);
    accepted.push(coupon);
  });

  // ---- manual discount (staff) --------------------------------------------------
  const manual = cart.manualDiscount;
  if (manual !== undefined) {
    const targets = candidates.filter((c) => c.line.taxableCents > 0);
    const base = targets.reduce((s, c) => s + c.line.taxableCents, 0);
    const amount: Cents =
      manual.kind === 'PERCENT'
        ? percentOf(cents(base), manual.bps, 'HALF_UP')
        : cents(Math.min(manual.cents, base));
    const threshold = policies.managerDiscountThreshold;
    const requiresManager =
      manual.kind === 'PERCENT'
        ? manual.bps > threshold.percentBps
        : manual.cents > threshold.amountCents;
    if (amount > 0) {
      const adjustment: Adjustment = {
        id: 'manual',
        kind: 'MANUAL',
        label: `Manual discount (${manual.reason})`,
        cents: negate(amount),
        lineIds: targets.map((c) => c.line.lineId),
        requiresManager,
      };
      applyDiscountToLines(lines, adjustment);
      adjustments.push(adjustment);
      if (requiresManager)
        warnings.push(
          'Manual discount exceeds the staff limit; a manager PIN is required before submit',
        );
    }
  }

  return { adjustments, warnings, waiveDeliveryFee };
}

/** Does a selector match a line? An empty selector matches everything (when `emptyMatchesAll`). */
function matches(sel: ItemSelector, c: Candidate, emptyMatchesAll: boolean): boolean {
  const hasItems = sel.itemIds.length > 0 || sel.categoryIds.length > 0;
  const hasSizes = sel.sizeKeys.length > 0;
  if (!hasItems && !hasSizes) return emptyMatchesAll;
  const itemOk =
    !hasItems ||
    sel.itemIds.includes(c.line.itemId) ||
    sel.categoryIds.includes(c.resolved.item.categoryId);
  const sizeOk = !hasSizes || sel.sizeKeys.includes(c.line.sizeKey);
  return itemOk && sizeOk;
}

type Outcome =
  | { kind: 'discount'; total: number; perLine: Map<string, number> }
  | { kind: 'free_delivery' }
  | { kind: 'ineligible'; reason: string };

interface Unit {
  lineId: string;
  cents: number;
}

/** Dearest first; equal prices in lineId order so the result does not depend on cart order. */
const dearestFirst = (a: Unit, b: Unit): number =>
  b.cents - a.cents || (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0);
const cheapestFirst = (a: Unit, b: Unit): number =>
  a.cents - b.cents || (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0);

/** Per-unit remaining prices of a line (largest-remainder split of its taxable amount). */
function units(c: Candidate): Unit[] {
  return allocate(cents(c.line.taxableCents), c.line.quantity).map((u) => ({
    lineId: c.line.lineId,
    cents: u,
  }));
}

function computeDiscount(coupon: MenuCoupon, eligible: Candidate[]): Outcome {
  const perLine = new Map<string, number>();
  const credit = (lineId: string, amount: number): void => {
    if (amount > 0) perLine.set(lineId, (perLine.get(lineId) ?? 0) + amount);
  };
  const total = (): number => [...perLine.values()].reduce((s, v) => s + v, 0);

  switch (coupon.type) {
    case 'FREE_DELIVERY':
      return { kind: 'free_delivery' };

    case 'PERCENT': {
      for (const c of eligible)
        credit(
          c.line.lineId,
          percentOf(cents(c.line.taxableCents), coupon.percentBps ?? 0, 'HALF_UP'),
        );
      return { kind: 'discount', total: total(), perLine };
    }

    case 'FIXED': {
      const base = eligible.reduce((s, c) => s + c.line.taxableCents, 0);
      const amount = Math.min(coupon.amountCents ?? 0, base);
      if (amount <= 0) return { kind: 'discount', total: 0, perLine };
      // Weights = eligible taxable; allocation happens in applyDiscountToLines.
      for (const c of eligible) perLine.set(c.line.lineId, c.line.taxableCents);
      return { kind: 'discount', total: amount, perLine };
    }

    case 'BOGO': {
      const bogo = coupon.bogo;
      if (bogo === undefined) return { kind: 'discount', total: 0, perLine };
      const all = eligible.flatMap(units).sort(dearestFirst);
      const groupSize = bogo.buy + bogo.get;
      for (let start = 0; start + groupSize <= all.length; start += groupSize) {
        // Within each group the cheapest `get` units are discounted.
        const group = all.slice(start, start + groupSize);
        for (const u of group.slice(bogo.buy))
          credit(u.lineId, percentOf(cents(u.cents), bogo.discountBps, 'HALF_UP'));
      }
      if (all.length < groupSize) {
        return {
          kind: 'ineligible',
          reason: `${coupon.code} needs ${groupSize} qualifying items (buy ${bogo.buy}, get ${bogo.get})`,
        };
      }
      return { kind: 'discount', total: total(), perLine };
    }

    case 'FIXED_PRICE_SET': {
      const setSize = coupon.setSize;
      const setPrice = coupon.setPriceCents ?? 0;
      const all = eligible.flatMap(units).sort(dearestFirst);
      if (all.length < setSize) {
        return {
          kind: 'ineligible',
          reason: `${coupon.code} needs ${setSize} qualifying item${setSize === 1 ? '' : 's'}`,
        };
      }
      for (let start = 0; start + setSize <= all.length; start += setSize) {
        const set = all.slice(start, start + setSize);
        const sum = set.reduce((s, u) => s + u.cents, 0);
        const saving = sum - setPrice;
        if (saving <= 0) continue;
        // Spread the set's saving over its units in proportion to their prices
        // (the same rule as every other discount, so tax categories stay fair).
        const shares = allocateByAmounts(
          cents(saving),
          set.map((u) => cents(u.cents)),
        );
        set.forEach((u, i) => {
          credit(u.lineId, shares[i] ?? 0);
        });
      }
      return { kind: 'discount', total: total(), perLine };
    }

    case 'FREE_ITEM': {
      const freeId = coupon.freeItemId;
      const holders = eligible
        .filter((c) => c.line.itemId === freeId)
        .flatMap(units)
        .sort(cheapestFirst);
      const cheapest = holders[0];
      if (cheapest === undefined) {
        return {
          kind: 'ineligible',
          reason: `${coupon.code} gives a free ${freeId ?? 'item'}; add it to the order to use the coupon`,
        };
      }
      credit(cheapest.lineId, cheapest.cents);
      return { kind: 'discount', total: total(), perLine };
    }
  }
}

function toAdjustment(
  coupon: MenuCoupon,
  kind: 'COUPON' | 'AUTOMATIC_DEAL',
  outcome: { total: number; perLine: Map<string, number> },
): Adjustment {
  return {
    id: `coupon:${coupon.id}`,
    kind,
    code: coupon.code,
    label: coupon.description,
    cents: -outcome.total,
    lineIds: [...outcome.perLine.keys()],
    requiresManager: false,
  };
}

function freeDeliveryAdjustment(coupon: MenuCoupon, kind: 'COUPON' | 'AUTOMATIC_DEAL'): Adjustment {
  return {
    id: `coupon:${coupon.id}`,
    kind,
    code: coupon.code,
    label: `${coupon.description} (applies to the delivery fee)`,
    cents: 0,
    lineIds: [],
    requiresManager: false,
  };
}
