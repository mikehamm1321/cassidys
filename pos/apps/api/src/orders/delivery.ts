import {
  DeliveryPreviewSchema,
  PricingContextSchema,
  type AddressLocation,
  type DeliveryPreview,
  type GeocodingAddress,
  type OrderSnapshot,
  type PublishedMenu,
} from '@cassidys/contracts';
import { geocodingAddress, matchDeliveryZones, type Clock } from '@cassidys/domain';
import { price } from '@cassidys/pricing';

/** Hub-only preview; no order events, client coordinates or independently calculated money. */
export async function prepareDeliveryPreview(input: {
  order: Pick<OrderSnapshot, 'id' | 'revision' | 'locationId' | 'channel' | 'cart' | 'customer'>;
  menu: PublishedMenu;
  clock: Clock;
  timeZone: string;
  /** When the order was started: a combo's window is judged then (wave 21); absent, now. */
  comboWindowAt?: string;
  /**
   * The moment the order is priced at when it is not now: an order already sent keeps the
   * time of its sale, a web or phone-agent order the time it was placed (see OrderService).
   */
  pricedAt?: string;
  /** The hub's answer to "first order here" (OrderService.firstOrder); absent, no. */
  isFirstOrder?: boolean;
  locate: (address: GeocodingAddress) => Promise<AddressLocation>;
}): Promise<DeliveryPreview> {
  const { order, menu, clock, timeZone } = input;
  let location: AddressLocation | null = null;
  const notices = ['Delivery preview only. The order has not changed.'];
  const result = (
    eligibility: DeliveryPreview['eligibility'],
    quote: DeliveryPreview['quote'] = null,
  ) =>
    DeliveryPreviewSchema.parse({
      orderId: order.id,
      orderRevision: order.revision,
      menuVersionId: menu.id,
      checkedAt: clock.now().toISOString(),
      eligibility,
      location,
      quote,
      notices,
    });
  const blocked = (
    reason: Extract<DeliveryPreview['eligibility'], { status: 'BLOCKED' }>['reason'],
  ) => result({ status: 'BLOCKED', reason });
  const customer = order.customer;
  if (!customer) return blocked('CUSTOMER_REQUIRED');
  if (customer.flags.includes('NO_DELIVERY')) return blocked('NO_DELIVERY');
  if (!customer.address) return blocked('ADDRESS_REQUIRED');
  const address = geocodingAddress(customer.address);
  const evidence = { postalCode: address.postalCode, country: address.country };
  let match = matchDeliveryZones(menu.document.delivery, evidence);
  if (match.status === 'UNRESOLVED' && match.reason === 'CONFIGURATION')
    return blocked('ZONE_CONFIGURATION');
  const needsCoordinates =
    menu.document.delivery.zones.some(
      (zone) =>
        zone.active && (zone.shape?.kind === 'RADIUS_MILES' || zone.shape?.kind === 'POLYGON'),
    ) || (menu.document.delivery.noDeliveryAreas ?? []).some((area) => area.active);
  if (match.status === 'UNRESOLVED' && needsCoordinates) {
    location = await input.locate(address);
    if (location.status === 'UNRESOLVED') return blocked('LOCATION_UNRESOLVED');
    if (Date.parse(location.lookedUpAt) > clock.now().getTime()) return blocked('INVALID_LOCATION');
    // Street/postal/locality centroids do not prove the selected address is inside a boundary.
    if (location.precision !== 'ROOFTOP') return blocked('IMPRECISE_LOCATION');
    if (location.stale)
      notices.push(
        'Using last-known address coordinates while lookup is unavailable. Check the saved address before accepting delivery.',
      );
    match = matchDeliveryZones(menu.document.delivery, {
      ...evidence,
      coordinates: location.coordinates,
    });
  }
  if (match.status === 'UNRESOLVED')
    return blocked(match.reason === 'CONFIGURATION' ? 'ZONE_CONFIGURATION' : 'ADDRESS_UNRESOLVED');
  if (match.status !== 'MATCH') return result(match);
  const zone = menu.document.delivery.zones.find((value) => value.id === match.zoneId);
  if (!zone) return blocked('ZONE_CONFIGURATION');
  const context = PricingContextSchema.parse({
    locationId: order.locationId,
    at: input.pricedAt ?? clock.now().toISOString(),
    ...(input.comboWindowAt === undefined ? {} : { comboWindowAt: input.comboWindowAt }),
    timeZone,
    channel: order.channel,
    fulfillmentType: 'DELIVERY',
    deliveryZoneId: zone.id,
    customerId: customer.customerId,
    isFirstOrder: input.isFirstOrder ?? false,
  });
  const quote = price(order.cart, menu.document, context);
  return result(
    {
      status: 'MATCH',
      zoneId: zone.id,
      zoneName: zone.name,
      feeCents: zone.feeCents,
      minimumSubtotalCents: zone.minimumSubtotalCents,
    },
    quote.ok ? { ...quote, menuVersionId: menu.id } : quote,
  );
}
