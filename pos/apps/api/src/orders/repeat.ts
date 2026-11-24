import {
  PricingContextSchema,
  RepeatPreviewSchema,
  type Cart,
  type OrderSnapshot,
  type PublishedMenu,
  type RepeatPreview,
  type QuoteResult,
} from '@cassidys/contracts';
import { price } from '@cassidys/pricing';
import { ApiError } from '../errors';
import { requestFingerprint } from '../idempotency/hash';

/** Read-only preparation. Confirmation must rebuild this preview and compare its hash. */
export async function prepareRepeat(
  source: OrderSnapshot,
  target: OrderSnapshot,
  menu: PublishedMenu,
  now: Date,
  timeZone: string,
  deliveryQuote?: (cart: Cart) => Promise<QuoteResult>,
): Promise<RepeatPreview> {
  if (
    target.fulfillmentStatus !== 'DRAFT' ||
    target.cart.lines.length ||
    target.cart.couponCodes.length ||
    target.cart.manualDiscount ||
    target.cart.declinedComplimentary.length
  )
    throw ApiError.conflict(
      'REPEAT_NEEDS_EMPTY_DRAFT',
      'Start an empty draft before repeating an order',
    );
  if (!target.customer || source.customer?.customerId !== target.customer.customerId)
    throw ApiError.notFound('Customer order');
  if (
    !source.submittedAt ||
    source.fulfillmentStatus === 'CANCELLED' ||
    !source.cart.lines.length ||
    !source.quote.ok
  )
    throw ApiError.conflict(
      'ORDER_NOT_REPEATABLE',
      'Choose a submitted, non-cancelled order with items',
    );
  const cart: Cart = {
    lines: source.cart.lines.map((line, index) => {
      const { combo: _oldDeal, ...meal } = line;
      return { ...structuredClone(meal), lineId: `repeat-${index + 1}` };
    }),
    couponCodes: [],
    declinedComplimentary: [],
  };
  const context = PricingContextSchema.parse({
    locationId: target.locationId,
    at: now.toISOString(),
    channel: target.channel,
    fulfillmentType: target.fulfillment.type,
    timeZone,
    ...(target.fulfillment.deliveryZoneId
      ? { deliveryZoneId: target.fulfillment.deliveryZoneId }
      : {}),
    customerId: target.customer.customerId,
    isFirstOrder: false,
  });
  const priced = deliveryQuote ? await deliveryQuote(cart) : price(cart, menu.document, context);
  const quote = priced.ok ? { ...priced, menuVersionId: menu.id } : priced;
  const notices = [
    'The new draft keeps its selected customer, contact details and fulfillment time.',
    // Shown to the cashier on the repeat review. Owner 2026-11-24: no screen names free items.
    'Current prices, tax and fees are recalculated by the hub.',
    'Review item recipes and saved line notes before sending this order.',
  ];
  if (
    source.cart.couponCodes.length ||
    source.cart.manualDiscount ||
    source.cart.lines.some((line) => line.combo)
  )
    notices.push(
      'Previous coupons, manual discounts and combo selections are not carried over. Apply any current offer separately.',
    );
  const previewHash = requestFingerprint('REPEAT', target.id, {
    sourceOrderId: source.id,
    sourceRevision: source.revision,
    targetRevision: target.revision,
    menuVersionId: menu.id,
    cart,
    quote,
  });
  return RepeatPreviewSchema.parse({
    sourceOrderId: source.id,
    sourceRevision: source.revision,
    targetOrderId: target.id,
    targetRevision: target.revision,
    menuVersionId: menu.id,
    cart,
    previousQuote: source.quote,
    quote,
    totalChangeCents: quote.ok ? quote.totalCents - source.quote.totalCents : null,
    lineChanges: source.quote.lines.map((line, index) => {
      const next = quote.ok ? quote.lines[index] : undefined;
      return {
        lineId: `repeat-${index + 1}`,
        previousCents: line.taxableCents,
        currentCents: next?.taxableCents ?? null,
        changeCents: next ? next.taxableCents - line.taxableCents : null,
      };
    }),
    notices,
    previewHash,
  });
}
