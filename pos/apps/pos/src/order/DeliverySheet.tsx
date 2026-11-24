import type { AddressLocation, OrderCustomer, OrderSnapshot } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { useMapConfig, usePublishedDeliveryArea } from '../api/maps';
import { MapPanel } from '../maps/MapPanel';
import { usePickedPosition } from '../maps/pickedPosition';
import type { DeliveryZone, MapLoader, NoDeliveryArea } from '../maps/types';
import type { LocalOrder } from '../outbox/types';
import { isConfirmed } from '../sync/localOrder';
import { money } from './menuView';
import './delivery-alert.css';

export interface DeliverySheetProps {
  order: LocalOrder;
  busy: boolean;
  onClose: () => void;
  onCustomer: () => void;
  onRecheck: () => void;
  onPickup: () => void;
  /** Change the order to dine-in; absent where the screen cannot (owner, 2026-11-14). */
  onDineIn?: (() => void) | undefined;
  /**
   * The Finish order step (Q-67): go on to the send the cashier pressed. Offered once the hub
   * has the customer's address and could price the delivery.
   */
  onContinue?: (() => void) | undefined;
  continueLabel?: string | undefined;
  /** The published menu's delivery zones, to draw; asked of the hub when not given. */
  zones?: readonly DeliveryZone[] | undefined;
  /** ADR-0017: the published menu's no-delivery shapes, to draw; the hub's when not given. */
  noDeliveryAreas?: readonly NoDeliveryArea[] | undefined;
  /** Mapbox GL JS by default; tests pass a fake. */
  mapLoader?: MapLoader | undefined;
}

/**
 * Wave 12: the delivery map. One pin for the address: the hub's own lookup when it has one,
 * else the suggestion the cashier just picked (memory only, never sent), else none. The fee
 * and zone stay the hub's answer; the map only draws.
 */
function DeliveryMap({
  address,
  location,
  zones,
  noDeliveryAreas,
  loader,
  refused,
}: {
  address: NonNullable<OrderCustomer['address']>;
  location: AddressLocation | null | undefined;
  zones: readonly DeliveryZone[] | undefined;
  noDeliveryAreas: readonly NoDeliveryArea[] | undefined;
  loader: MapLoader | undefined;
  /** The hub refused the address: its marker is red. */
  refused: boolean;
}) {
  const config = useMapConfig();
  const token = config === undefined ? undefined : (config.map?.publicToken ?? null);
  const published = usePublishedDeliveryArea(typeof token === 'string' && zones === undefined);
  const picked = usePickedPosition(address);
  const position = location?.status === 'MATCH' ? location.coordinates : (picked ?? null);
  const line = [address.line1, address.line2, address.city].filter(Boolean).join(', ');
  return (
    <>
      <h3>Map</h3>
      {position === null && <p>No position for this address yet</p>}
      {location?.status !== 'MATCH' && picked && (
        <p className="pos-muted">Pin from the picked suggestion. The hub has not placed it.</p>
      )}
      <MapPanel
        label="Delivery map"
        token={token}
        shop={config?.shop ?? null}
        zones={zones ?? published.zones}
        noDeliveryAreas={noDeliveryAreas ?? published.noDeliveryAreas}
        pins={
          position === null
            ? []
            : [
                {
                  id: 'delivery',
                  label: 'Delivery address',
                  kind: refused ? 'refused' : 'delivery',
                  address: line,
                  position,
                },
              ]
        }
        loader={loader}
      />
    </>
  );
}

type BlockedReason = Extract<
  NonNullable<NonNullable<OrderSnapshot['delivery']>['eligibility']>,
  { status: 'BLOCKED' }
>['reason'];

/**
 * N-9 (review A1): the Delivery check line for each reason the hub can block delivery: what
 * went wrong and what the cashier does next, in agreement with the hub's message shown under
 * it (OrderService delivery messages). The red "We do not deliver to this address" alert above
 * it is shown for every one of them (the owner, 2026-11-24); this line is the why.
 */
const BLOCKED_LINES: Record<BlockedReason, string> = {
  CUSTOMER_REQUIRED: 'No customer selected yet. Select the customer and their address.',
  ADDRESS_REQUIRED: 'No delivery address selected yet. Select one to check delivery.',
  NO_DELIVERY: 'This customer is marked no delivery. Offer pickup, or ask a manager.',
  ZONE_CONFIGURATION: 'The delivery area is not set up correctly. Ask a manager, or offer pickup.',
  ADDRESS_UNRESOLVED:
    'The address could not be matched to a delivery area. Check the street, city and ZIP.',
  IMPRECISE_LOCATION:
    'The address could not be pinned to the building. Check the house number, or offer pickup.',
  LOCATION_UNRESOLVED:
    'The address could not be located. Check the street and number, or try again.',
  INVALID_LOCATION:
    'The saved location for this address needs checking. Press Check address again.',
};

/** Displays only the hub's saved evidence and amounts. Mutations use the parent order client. */
export function DeliverySheet({
  order,
  busy,
  onClose,
  onCustomer,
  onRecheck,
  onPickup,
  onDineIn,
  onContinue,
  continueLabel = 'Continue',
  zones,
  noDeliveryAreas,
  mapLoader,
}: DeliverySheetProps) {
  const confirmed = isConfirmed(order);
  const snapshot = confirmed ? order.snapshot : undefined;
  const address = snapshot?.customer?.address;
  const delivery = snapshot?.delivery;
  const eligibility = delivery?.eligibility;
  const quote = snapshot?.quote;
  const deliveryFee = quote?.ok ? quote.fees.find((fee) => fee.kind === 'DELIVERY') : undefined;
  const draft = !order.snapshot || order.snapshot.fulfillmentStatus === 'DRAFT';
  const location = delivery?.location;
  // The shop does not deliver to the address on the order: it is outside every zone or inside
  // a no-delivery shape (OUTSIDE), or the hub cannot confirm it (BLOCKED: the map lookup could
  // not place it, it is too rough, the area is mis-set, the customer is marked no delivery).
  // All of them get the red alert. The owner, 2026-11-24, when a night's change had left it for
  // OUTSIDE and a marked customer only: "Why doesn't a failed Maps address say no delivery
  // anymore? We need to say we don't deliver there." The line in the Delivery check still says
  // which it is (BLOCKED_LINES), so the cashier can check the street or try again.
  // Only about the address now on the order: an older verdict kept after the customer was
  // changed to one with no address is not "we do not deliver to this address".
  const refused =
    address !== undefined &&
    (eligibility?.status === 'OUTSIDE' || eligibility?.status === 'BLOCKED');
  // No address to deliver to (or one the shop does not go to): the order can only go on as
  // pickup or dine-in, so those are the main actions (owner, 2026-11-14).
  const noWay = refused || (confirmed && address === undefined);
  return (
    <Sheet
      open
      title="Delivery details"
      side="right"
      size="lg"
      onClose={onClose}
      actions={
        draft ? (
          <>
            <Button variant="secondary" disabled={busy || !confirmed} onClick={onRecheck}>
              Check address again
            </Button>
            <Button variant={noWay ? 'primary' : 'secondary'} disabled={busy} onClick={onPickup}>
              Change to pickup
            </Button>
            {onDineIn && (
              <Button variant={noWay ? 'primary' : 'secondary'} disabled={busy} onClick={onDineIn}>
                Change to dine-in
              </Button>
            )}
            {onContinue && (
              <Button
                variant="primary"
                disabled={busy || address === undefined || quote?.ok !== true}
                onClick={onContinue}
              >
                {continueLabel}
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      <div className="pos-delivery-details">
        {!confirmed ? (
          <p role="status">
            Waiting for the hub to confirm changes. Delivery eligibility and totals will update when
            it answers.
          </p>
        ) : (
          <>
            {refused && (
              // Owner, 2026-11-14: seen at once, so the cashier tells the customer on the phone.
              <div
                className="pos-delivery-refused"
                role="alert"
                aria-label="We do not deliver to this address"
              >
                <svg width="56" height="56" viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="11" fill="currentColor" />
                  <path
                    d="M7.5 7.5l9 9M16.5 7.5l-9 9"
                    stroke="var(--ui-danger)"
                    strokeWidth="2.6"
                    strokeLinecap="round"
                  />
                </svg>
                <div>
                  <strong>We do not deliver to this address</strong>
                  <span>
                    Tell the customer. They can pick the order up, or give another address.
                  </span>
                </div>
              </div>
            )}
            <h3>Selected address</h3>
            {address ? (
              <div>
                <p>
                  <strong>
                    {snapshot.customer?.name} · {address.label}
                  </strong>
                </p>
                <p>{address.line1}</p>
                {address.line2 && <p>{address.line2}</p>}
                <p>
                  {address.city}, {address.region} {address.postalCode}
                </p>
                {address.instructions && (
                  <p className="pos-customer-notes">{address.instructions}</p>
                )}
              </div>
            ) : (
              <>
                <p>Select a customer and saved delivery address.</p>
                <p className="pos-delivery-not-delivery">
                  Not a delivery? Change it to pickup{onDineIn ? ' or dine-in' : ''} below: no
                  address is needed.
                </p>
              </>
            )}
            <h3>Delivery check</h3>
            {eligibility?.status === 'MATCH' ? (
              <>
                <p>
                  <strong>{eligibility.zoneName}</strong> · In delivery area
                </p>
                <dl className="pos-facts">
                  <dt>{deliveryFee?.label ?? 'Configured delivery fee'}</dt>
                  <dd>{money(deliveryFee?.cents ?? eligibility.feeCents)}</dd>
                  <dt>Food minimum after discounts</dt>
                  <dd>{money(eligibility.minimumSubtotalCents)}</dd>
                </dl>
              </>
            ) : (
              <p>
                {address === undefined
                  ? BLOCKED_LINES.ADDRESS_REQUIRED
                  : eligibility?.status === 'OUTSIDE'
                    ? 'Outside the delivery area.'
                    : eligibility?.status === 'BLOCKED'
                      ? BLOCKED_LINES[eligibility.reason]
                      : eligibility?.status === 'AMBIGUOUS'
                        ? 'Delivery areas overlap; a manager needs to correct the configuration.'
                        : 'Delivery is not confirmed.'}
              </p>
            )}
            {quote && !quote.ok && (
              <div role="alert">
                {quote.errors.map((error, index) => (
                  <p key={index}>{error.message}</p>
                ))}
              </div>
            )}
            {quote?.ok && (
              <dl className="pos-facts">
                <dt>Food subtotal</dt>
                <dd>{money(quote.subtotalCents)}</dd>
                <dt>Discounts</dt>
                <dd>{money(quote.discountCents)}</dd>
                <dt>Tax</dt>
                <dd>{money(quote.taxCents)}</dd>
                <dt>Order total</dt>
                <dd>{money(quote.totalCents)}</dd>
              </dl>
            )}
            {location?.status === 'MATCH' && (
              <p>
                {location.source === 'CACHE' ? 'Saved location' : 'Address lookup'} ·{' '}
                {location.precision === 'ROOFTOP'
                  ? 'Exact address'
                  : `${location.precision.toLowerCase()} location`}
                <br />
                Last located: {new Date(location.lookedUpAt).toLocaleString()}
                {location.stale && <strong> · Needs a fresh lookup</strong>}
              </p>
            )}
            {delivery?.notices.map((notice) => (
              <p role="status" key={notice}>
                {notice}
              </p>
            ))}
            {address && (
              <DeliveryMap
                address={address}
                location={location}
                zones={zones}
                noDeliveryAreas={noDeliveryAreas}
                loader={mapLoader}
                refused={refused}
              />
            )}
          </>
        )}
        {draft && (
          <Button disabled={busy} onClick={onCustomer}>
            Select customer / address
          </Button>
        )}
      </div>
    </Sheet>
  );
}
