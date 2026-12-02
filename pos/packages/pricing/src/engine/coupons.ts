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
import type { ErrorCollector } from './errors';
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
 * one non-stackable code is accepted. An `exclusive` coupon (owner, 2026-11-14) is the only
 * discount on the order: no second code and no manual discount beside it.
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

  // Q-07, owner 2026-11-14 (">10% needs manager"): a percent code above the staff limit
  // needs a manager, like a manual percent. Automatic deals are the shop's own, never asked.
  const overStaffLimit = (coupon: MenuCoupon): boolean =>
    coupon.type === 'PERCENT' &&
    (coupon.percentBps ?? 0) > policies.managerDiscountThreshold.percentBps;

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
  // `exclusive` is about codes and staff discounts only: an automatic deal may sit beside one
  // staff discount (wave 20 rule, written down rather than changed; Cassidy's has no
  // automatic deals). Under the default policy the code then skips the deal's lines.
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
      // No "did you mean" for a code, on any channel (security review S-1, 2026-11-24): the
      // website's quote is open to anyone, and a blank or one letter was answered with real
      // codes, the counter-only ones among them. A code is a secret a customer is given.
      errors.add('COUPON_UNKNOWN', `"${raw}" is not a coupon we recognise`, { path });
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
    // Stacking (Q-05). An exclusive coupon never shares the order, whatever the policy.
    if (accepted.length > 0) {
      const policy = policies.couponStacking;
      const allStackable = coupon.stackable && accepted.every((c) => c.stackable);
      const exclusive = coupon.exclusive === true || accepted.some((c) => c.exclusive === true);
      if (
        exclusive ||
        policy === 'NONE' ||
        (policy === 'ONE_ORDER_COUPON_PLUS_LINE_DEALS' && !allStackable)
      ) {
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
    const adjustment = toAdjustment(coupon, 'COUPON', outcome, overStaffLimit(coupon));
    applyDiscountToLines(lines, adjustment, outcome.perLine);
    adjustments.push(adjustment);
    accepted.push(coupon);
    if (adjustment.requiresManager)
      warnings.push(
        `${coupon.code} is more than the staff discount limit; a manager PIN is required`,
      );
  });

  // ---- manual discount (staff) --------------------------------------------------
  const manual = cart.manualDiscount;
  const sole = accepted.find((c) => c.exclusive === true);
  if (manual !== undefined && sole !== undefined) {
    // Owner, 2026-11-14: one discount per order; a staff discount never rides on a coupon.
    errors.add(
      'COUPON_STACKING',
      `A staff discount cannot be combined with ${sole.code}; use one of them`,
      { path: 'manualDiscount' },
    );
  } else if (manual !== undefined) {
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
      // Capped at what the line still costs (A9-01: an old menu may carry > 100%).
      for (const c of eligible)
        credit(
          c.line.lineId,
          Math.min(
            c.line.taxableCents,
            percentOf(cents(c.line.taxableCents), coupon.percentBps ?? 0, 'HALF_UP'),
          ),
        );
      return { kind: 'discount', total: total(), perLine };
    }

    case 'FIXED': {
      if (coupon.amountOff === 'ONE_UNIT') {
        // One pizza, once: the dearest qualifying unit, never more than it still costs.
        const dearest = eligible.flatMap(units).sort(dearestFirst)[0];
        if (dearest !== undefined)
          credit(dearest.lineId, Math.min(coupon.amountCents ?? 0, dearest.cents));
        return { kind: 'discount', total: total(), perLine };
      }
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
        // A unit is never credited more than it costs (A9-01: BOGO 200% on an old menu).
        for (const u of group.slice(bogo.buy))
          credit(
            u.lineId,
            Math.min(u.cents, percentOf(cents(u.cents), bogo.discountBps, 'HALF_UP')),
          );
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
  requiresManager = false,
): Adjustment {
  return {
    id: `coupon:${coupon.id}`,
    kind,
    code: coupon.code,
    label: coupon.description,
    cents: -outcome.total,
    lineIds: [...outcome.perLine.keys()],
    requiresManager,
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
