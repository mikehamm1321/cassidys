import {
  DeliveryPreviewSchema,
  PricingContextSchema,
  type AddressLocation,
  type DeliveryPreview,
  type DeliveryStaffConfirmation,
  type DeliveryUncheckedReason,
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
  /**
   * Owner's note 9: staff confirmed on the map an address the hub could not check (the order's
   * kept confirmation). Used only for the same address and customer version, and only while
   * the hub would offer it again; never coordinates.
   */
  staffConfirmation?: DeliveryStaffConfirmation | undefined;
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
  const addressId = customer.address.id;
  const evidence = { postalCode: address.postalCode, country: address.country };
  const priced = (zone: MenuZone, confirmedByStaff: boolean) => {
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
        ...(confirmedByStaff ? { confirmedByStaff: true as const } : {}),
      },
      quote.ok ? { ...quote, menuVersionId: menu.id } : quote,
    );
  };
  // Note 9: the hub could not check the address. Staff may confirm it on the map only where
  // the fee cannot be in doubt (one active zone) and no pocket could hold it (no active
  // no-delivery shape, which the POS map does not draw: ADR-0017).
  const activeZones = menu.document.delivery.zones.filter((zone) => zone.active);
  const confirmable =
    activeZones.length === 1 &&
    !(menu.document.delivery.noDeliveryAreas ?? []).some((area) => area.active);
  const unchecked = (reason: DeliveryUncheckedReason) => {
    const [zone] = activeZones;
    if (!confirmable || zone === undefined) return blocked(reason);
    const confirmation = input.staffConfirmation;
    if (
      confirmation?.addressId === addressId &&
      confirmation.customerVersion === customer.customerVersion
    )
      return priced(zone, true);
    return result({ status: 'BLOCKED', reason, confirmable: true });
  };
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
    if (location.status === 'UNRESOLVED') return unchecked('LOCATION_UNRESOLVED');
    if (Date.parse(location.lookedUpAt) > clock.now().getTime())
      return unchecked('INVALID_LOCATION');
    // Street/postal/locality centroids do not prove the selected address is inside a boundary.
    if (location.precision !== 'ROOFTOP') return unchecked('IMPRECISE_LOCATION');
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
    return match.reason === 'CONFIGURATION'
      ? blocked('ZONE_CONFIGURATION')
      : unchecked('ADDRESS_UNRESOLVED');
  // OUTSIDE (the hub placed it outside) and AMBIGUOUS are never confirmed by staff.
  if (match.status !== 'MATCH') return result(match);
  const zone = menu.document.delivery.zones.find((value) => value.id === match.zoneId);
  if (!zone) return blocked('ZONE_CONFIGURATION');
  return priced(zone, false);
}

type MenuZone = PublishedMenu['document']['delivery']['zones'][number];
