import type {
  CartLine,
  ItemSelector,
  MenuCoupon,
  MenuDocument,
  OrderEditEvent,
} from '@cassidys/contracts';
import type { LocalOrder } from '../../outbox/types';
import { isConfirmed } from '../../sync/localOrder';
import { money } from '../menuView';

/** One tile of the Discounts sheet. Nothing here is a price: the hub prices the choice. */
export interface DiscountTile {
  code: string;
  /** The coupon's own description, as the owner wrote it in the menu. */
  label: string;
  /** On the order now (marked on its tile). */
  applied: boolean;
  /** Why it cannot be chosen for this ticket; absent when it can. */
  disabledReason?: string | undefined;
  /** Above the staff percent limit (Q-07): the hub will ask for a manager's PIN. */
  needsManager: boolean;
}

/** Why a manager-needing discount is off while the hub cannot approve it. */
export const NEEDS_HUB = 'Needs the hub for a manager PIN';

/** Channels where a person at the shop takes the order: where staff give discounts. */
const STAFF_CHANNELS = ['COUNTER', 'PHONE'] as const;

const CHANNEL_WORDS: Readonly<Record<string, string>> = {
  WEB: 'website orders',
  AI_PHONE: 'phone-assistant orders',
  MARKETPLACE: 'marketplace orders',
  COUNTER: 'counter orders',
  PHONE: 'phone orders',
};

const sameCode = (a: string, b: string): boolean =>
  a.trim().toUpperCase() === b.trim().toUpperCase();

/**
 * The discounts staff may give, in a fixed order (percent ones by size, then $ off ones by
 * size), each marked applied or disabled with a plain reason. Only a display: whether a
 * coupon really applies, and for how much, is the hub's answer (ADR-0004).
 */
export function discountTiles(
  menu: MenuDocument,
  order: LocalOrder,
  opts: { hubAway?: boolean | undefined } = {},
): DiscountTile[] {
  // A manager approves only at the hub, and a queued discount the hub refuses would hold the
  // whole order (its send too) in the outbox until a person acts: so not while it is away.
  const managerOff = order.queued > 0 || opts.hubAway === true;
  const channel = order.snapshot?.channel ?? 'COUNTER';
  const lines = order.cart.lines.filter((l) => l.combo === undefined);
  const limit = menu.policies.managerDiscountThreshold.percentBps;
  const offered = menu.coupons
    .map((coupon, index) => ({ coupon, index }))
    .filter(
      ({ coupon }) =>
        coupon.active &&
        !coupon.automatic &&
        (coupon.channels === undefined ||
          coupon.channels.some((c) => (STAFF_CHANNELS as readonly string[]).includes(c))),
    )
    .sort(
      (a, b) => rank(a.coupon) - rank(b.coupon) || size(a.coupon, b.coupon) || a.index - b.index,
    );
  return offered.map(({ coupon }) => {
    const needsManager = coupon.type === 'PERCENT' && (coupon.percentBps ?? 0) > limit;
    const applied = order.cart.couponCodes.some((c) => sameCode(c, coupon.code));
    const reason =
      whyNot(coupon, menu, order, lines, channel) ??
      (needsManager && managerOff && !applied ? NEEDS_HUB : undefined);
    return {
      code: coupon.code,
      label: coupon.description,
      applied,
      ...(reason === undefined ? {} : { disabledReason: reason }),
      needsManager,
    };
  });
}

/** Percent discounts first, then amounts off, then everything else. */
function rank(c: MenuCoupon): number {
  return c.type === 'PERCENT' ? 0 : c.type === 'FIXED' ? 1 : 2;
}
/** Smaller percent first; bigger amount off first (the owner's list: $3 XL, $2 L, $1 M). */
function size(a: MenuCoupon, b: MenuCoupon): number {
  if (a.type === 'PERCENT' && b.type === 'PERCENT')
    return (a.percentBps ?? 0) - (b.percentBps ?? 0);
  if (a.type === 'FIXED' && b.type === 'FIXED') return (b.amountCents ?? 0) - (a.amountCents ?? 0);
  return 0;
}

function whyNot(
  coupon: MenuCoupon,
  menu: MenuDocument,
  order: LocalOrder,
  lines: CartLine[],
  channel: string,
): string | undefined {
  if (order.cart.lines.length === 0) return 'Add an item first';
  if (coupon.channels !== undefined && !coupon.channels.includes(channel as never))
    return `Not for ${CHANNEL_WORDS[channel] ?? 'this order'}`;
  const type = order.fulfillment.type;
  if (coupon.fulfillmentTypes !== undefined && !coupon.fulfillmentTypes.includes(type))
    return `Only for ${coupon.fulfillmentTypes.map((f) => f.toLowerCase().replace('_', '-')).join(' or ')} orders`;
  if (!lines.some((line) => fits(coupon, menu, line))) return nothingFits(coupon.appliesTo, menu);
  const quote = order.snapshot?.quote;
  if (
    coupon.minSubtotalCents > 0 &&
    isConfirmed(order) &&
    quote?.ok === true &&
    quote.subtotalCents < coupon.minSubtotalCents
  )
    return `Needs an order of ${money(coupon.minSubtotalCents)}`;
  return undefined;
}

function fits(coupon: MenuCoupon, menu: MenuDocument, line: CartLine): boolean {
  return (
    matches(coupon.appliesTo, menu, line, true) && !matches(coupon.excludes, menu, line, false)
  );
}

/** The engine's selector rule (packages/pricing coupons.ts `matches`), for the display. */
function matches(
  sel: ItemSelector,
  menu: MenuDocument,
  line: CartLine,
  emptyAll: boolean,
): boolean {
  const hasItems = sel.itemIds.length > 0 || sel.categoryIds.length > 0;
  const hasSizes = sel.sizeKeys.length > 0;
  if (!hasItems && !hasSizes) return emptyAll;
  const item = menu.items.find((i) => i.id === line.itemId);
  if (item === undefined) return false;
  const sizeKey = item.variants.find((v) => v.id === line.variantId)?.sizeKey;
  const itemOk =
    !hasItems || sel.itemIds.includes(item.id) || sel.categoryIds.includes(item.categoryId);
  const sizeOk = !hasSizes || (sizeKey !== undefined && sel.sizeKeys.includes(sizeKey));
  return itemOk && sizeOk;
}

/** "No Extra Large pizza on the ticket", from the menu's own size and item names. */
function nothingFits(sel: ItemSelector, menu: MenuDocument): string {
  if (sel.sizeKeys.length === 0) return 'Nothing on the ticket it applies to';
  const items = menu.items.filter(
    (i) => sel.itemIds.includes(i.id) || sel.categoryIds.includes(i.categoryId),
  );
  const names = sel.sizeKeys.map(
    (key) =>
      items.flatMap((i) => i.variants).find((v) => v.sizeKey === key)?.name ??
      menu.items.flatMap((i) => i.variants).find((v) => v.sizeKey === key)?.name ??
      key,
  );
  const noun = items.length > 0 && items.every((i) => i.kind === 'PIZZA') ? ' pizza' : '';
  return `No ${names.join(' or ')}${noun} on the ticket`;
}

/** What takes every discount off the order: each coupon code, and a staff manual discount. */
export function removeEvents(order: LocalOrder): OrderEditEvent[] {
  return [
    ...order.cart.couponCodes.map((code): OrderEditEvent => ({
      type: 'AdjustmentRemoved',
      adjustment: { kind: 'COUPON', code },
    })),
    ...(order.cart.manualDiscount === undefined
      ? []
      : [{ type: 'AdjustmentRemoved', adjustment: { kind: 'MANUAL' } } satisfies OrderEditEvent]),
  ];
}

/**
 * One discount per order (owner, 2026-11-14): choosing one takes off whatever is on and puts
 * this one on, in one change, so the hub never sees two at once.
 */
export function chooseEvents(order: LocalOrder, code: string): OrderEditEvent[] {
  return [
    ...removeEvents(order),
    { type: 'AdjustmentApplied', adjustment: { kind: 'COUPON', code } },
  ];
}
