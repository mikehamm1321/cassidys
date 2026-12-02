import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { OrderSnapshot } from '@cassidys/contracts';
import { OrderSnapshotSchema } from '@cassidys/contracts';
import { DeliverySheet } from '../src/order/DeliverySheet';
import { localFromSnapshot } from '../src/sync';
import { draftSnapshot } from './fake-hub';

const snapshot = (): OrderSnapshot => ({
  ...OrderSnapshotSchema.parse(draftSnapshot({ type: 'DELIVERY' })),
  customer: {
    customerId: '11111111-1111-4111-8111-111111111111',
    customerVersion: 1,
    name: 'Synthetic',
    flags: [],
    address: {
      id: '22222222-2222-4222-8222-222222222222',
      label: 'Home',
      line1: '100 Synthetic Street',
      line2: 'Unit 2',
      city: 'Testville',
      region: 'CA',
      postalCode: '95076',
      country: 'US',
      primary: true,
      instructions: 'Side door',
    },
  },
  delivery: {
    menuVersionId: '33333333-3333-4333-8333-333333333333',
    checkedAt: '2026-11-08T20:00:00Z',
    eligibility: {
      status: 'MATCH',
      zoneId: 'synthetic',
      zoneName: 'Synthetic delivery area',
      feeCents: 300,
      minimumSubtotalCents: 1500,
    },
    location: {
      status: 'MATCH',
      coordinates: { latitude: 1, longitude: 1 },
      provider: 'test',
      precision: 'ROOFTOP',
      source: 'CACHE',
      stale: true,
      lookedUpAt: '2026-11-07T20:00:00Z',
      freshUntil: '2026-11-08T19:00:00Z',
    },
    notices: [
      'Using last-known address coordinates while lookup is unavailable. Check the saved address before accepting delivery.',
    ],
  },
});
const callbacks = () => ({
  busy: false,
  onClose: vi.fn(),
  onCustomer: vi.fn(),
  onRecheck: vi.fn(),
  onPickup: vi.fn(),
});

it('shows a waived hub delivery fee instead of the standard zone charge', () => {
  const base = snapshot();
  if (!base.quote.ok) throw new Error('Expected priced fixture');
  base.quote.fees = [
    { kind: 'DELIVERY', label: 'Delivery fee (waived)', cents: 0, taxable: false },
  ];
  render(<DeliverySheet order={localFromSnapshot(base)} {...callbacks()} />);
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText('Delivery fee (waived)')).toBeTruthy();
  expect(dialog.queryByText('$3.00')).toBeNull();
});

it('shows the selected address and hub fee/minimum with explicit stale cached evidence', () => {
  const actions = callbacks();
  render(<DeliverySheet order={localFromSnapshot(snapshot())} {...actions} />);
  const dialog = within(screen.getByRole('dialog', { name: 'Delivery details' }));
  expect(dialog.getByText('100 Synthetic Street')).toBeTruthy();
  expect(dialog.getByText('Side door')).toBeTruthy();
  expect(dialog.getByText('Synthetic delivery area')).toBeTruthy();
  expect(dialog.getByText('$3.00')).toBeTruthy();
  expect(dialog.getByText('$15.00')).toBeTruthy();
  expect(dialog.getByText(/Using last-known/)).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: 'Check address again' }));
  expect(actions.onRecheck).toHaveBeenCalledOnce();
});

it('hides old eligibility and amounts while a change is queued', () => {
  render(
    <DeliverySheet order={{ ...localFromSnapshot(snapshot()), queued: 1 }} {...callbacks()} />,
  );
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText(/Waiting for the hub/)).toBeTruthy();
  expect(dialog.queryByText('Synthetic delivery area')).toBeNull();
  expect(dialog.queryByText('$3.00')).toBeNull();
  expect(
    dialog.getByRole<HTMLButtonElement>('button', { name: 'Check address again' }).disabled,
  ).toBe(true);
});

it.each(['OUTSIDE', 'AMBIGUOUS', 'BLOCKED'] as const)(
  'shows %s and offers customer or pickup recovery without invented totals',
  (status) => {
    const base = snapshot();
    if (!base.delivery) throw new Error('Missing evidence');
    base.delivery.eligibility =
      status === 'OUTSIDE'
        ? { status }
        : status === 'AMBIGUOUS'
          ? { status, zoneIds: ['a', 'b'] }
          : { status, reason: 'NO_DELIVERY' };
    base.quote = {
      ok: false,
      errors: [
        {
          code: 'DELIVERY_UNRESOLVED',
          message: 'Resolve delivery before sending',
          suggestions: [],
        },
      ],
    };
    const actions = callbacks();
    render(<DeliverySheet order={localFromSnapshot(base)} {...actions} />);
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Resolve delivery before sending')).toBeTruthy();
    expect(dialog.queryByText('$3.00')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Select customer / address' }));
    expect(actions.onCustomer).toHaveBeenCalledOnce();
    fireEvent.click(dialog.getByRole('button', { name: 'Change to pickup' }));
    expect(actions.onPickup).toHaveBeenCalledOnce();
  },
);

// Owner, 2026-11-14: "a bland simple line saying outside of the delivery area, it needs to
// have a red x or something as soon as the address is selected".
// The rows here are the shop refusing outright: OUTSIDE (outside every zone, or inside a
// no-delivery cut-out) and a customer it has marked "no delivery". The red alert for an address
// the map lookup cannot place is in the cases below.
it.each([
  ['OUTSIDE', { status: 'OUTSIDE' }, 'Outside the delivery area.'],
  [
    'BLOCKED',
    { status: 'BLOCKED', reason: 'NO_DELIVERY' },
    'This customer is marked no delivery. Offer pickup, or ask a manager.',
  ],
] as const)(
  '%s: a red alert says we do not deliver there, first on the sheet',
  (_, verdict, line) => {
    const base = snapshot();
    if (!base.delivery) throw new Error('Missing evidence');
    base.delivery.eligibility = verdict;
    const actions = callbacks();
    render(<DeliverySheet order={localFromSnapshot(base)} {...actions} />);
    const dialog = screen.getByRole('dialog');
    const alert = within(dialog).getByRole('alert', { name: 'We do not deliver to this address' });
    expect(alert.className).toContain('pos-delivery-refused');
    // The X is a picture for sighted staff; the words carry the meaning for everyone.
    expect(alert.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(within(alert).getByText(/Tell the customer/)).toBeTruthy();
    // First thing in the details, above the address itself.
    const details = dialog.querySelector('.pos-delivery-details');
    expect(details?.firstElementChild).toBe(alert);
    // Pickup is the way forward, so it is the main action; the order cannot go on as delivery.
    const pickup = within(dialog).getByRole('button', { name: 'Change to pickup' });
    expect(pickup.className).toContain('ui-button-primary');
    fireEvent.click(pickup);
    expect(actions.onPickup).toHaveBeenCalledOnce();
    // The heading line agrees with the alert, and the pin is the refused one.
    expect(within(dialog).getByText(line)).toBeTruthy();
    expect(dialog.textContent).not.toContain('Inside an area the shop does not deliver to');
    expect(dialog.querySelector('.pos-map-row')?.className).toContain('pos-status-refused');
  },
);

// N-9 (review A1): what the hub's message under it says, for each reason it can give.
const HUB_MESSAGES = {
  CUSTOMER_REQUIRED: 'Select a customer and delivery address.',
  ADDRESS_REQUIRED: 'Select a saved delivery address.',
  NO_DELIVERY:
    'This customer is marked no delivery. Choose pickup or ask a manager to review the customer profile.',
  ZONE_CONFIGURATION: 'Delivery areas need configuration. Ask a manager or choose pickup.',
  ADDRESS_UNRESOLVED: 'The saved address could not be matched to a delivery area.',
  IMPRECISE_LOCATION: 'The address location is not precise enough to confirm delivery.',
  LOCATION_UNRESOLVED: 'Address lookup is unavailable or unresolved. Choose pickup or try again.',
  INVALID_LOCATION: 'The saved address location needs to be checked again.',
} as const;
it.each([
  ['CUSTOMER_REQUIRED', 'No customer selected yet. Select the customer and their address.'],
  ['ADDRESS_REQUIRED', 'No delivery address selected yet. Select one to check delivery.'],
  [
    'ZONE_CONFIGURATION',
    'The delivery area is not set up correctly. Ask a manager, or offer pickup.',
  ],
  [
    'ADDRESS_UNRESOLVED',
    'The address could not be matched to a delivery area. Check the street, city and ZIP.',
  ],
  [
    'IMPRECISE_LOCATION',
    'The address could not be pinned to the building. Check the house number, or offer pickup.',
  ],
  [
    'LOCATION_UNRESOLVED',
    'The address could not be located. Check the street and number, or try again.',
  ],
  [
    'INVALID_LOCATION',
    'The saved location for this address needs checking. Press Check address again.',
  ],
] as const)(
  'BLOCKED %s: the amber "could not check" alert, and under it the line that says why',
  (reason, line) => {
    // Note 9 (owner, 2026-11-25; replaces the red alert of 2026-11-24 for these): "the delivery
    // address was obviously within the radius but it gave me that message". Not located is not
    // outside: the red alert is only for an address the hub placed outside, or a customer marked
    // no delivery. Here the hub offers no staff confirmation, so pickup is the way forward.
    const base = snapshot();
    if (!base.delivery) throw new Error('Missing evidence');
    base.delivery.eligibility = { status: 'BLOCKED', reason };
    base.quote = {
      ok: false,
      errors: [{ code: 'DELIVERY_UNRESOLVED', message: HUB_MESSAGES[reason], suggestions: [] }],
    };
    const actions = { ...callbacks(), onDeliverHere: vi.fn() };
    render(<DeliverySheet order={localFromSnapshot(base)} {...actions} />);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(line)).toBeTruthy();
    // The hub's own message is still shown under it.
    expect(within(dialog).getByText(HUB_MESSAGES[reason])).toBeTruthy();
    expect(screen.queryByRole('alert', { name: 'We do not deliver to this address' })).toBeNull();
    const alert = within(dialog).getByRole('alert', { name: 'Could not check this address' });
    expect(alert.className).toContain('pos-delivery-unchecked');
    expect(
      within(alert).getByText(/Choose pickup, or ask a manager to check the address\./),
    ).toBeTruthy();
    // First thing in the details, above the address itself.
    expect(dialog.querySelector('.pos-delivery-details')?.firstElementChild).toBe(alert);
    expect(dialog.textContent).not.toContain('Inside an area the shop does not deliver to');
    // Nothing to confirm: no Deliver here, and pickup is the main action.
    expect(within(dialog).queryByRole('button', { name: 'Deliver here' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Change to pickup' }).className).toContain(
      'ui-button-primary',
    );
    // The pin is not drawn as refused: the hub did not place it outside.
    expect(dialog.querySelector('.pos-map-row')?.className ?? '').not.toContain(
      'pos-status-refused',
    );
  },
);

// Note 9: what the cashier is told when the hub could not check the address and staff may.
const UNCHECKED_WORDS =
  'The address lookup is off or did not find it. Look at the map. If the address is inside the delivery area, tap Deliver here.';
it.each([
  'ADDRESS_UNRESOLVED',
  'IMPRECISE_LOCATION',
  'LOCATION_UNRESOLVED',
  'INVALID_LOCATION',
] as const)(
  'note 9, BLOCKED %s and confirmable: amber, not red, and Deliver here sends the confirmation',
  (reason) => {
    const base = snapshot();
    if (!base.delivery) throw new Error('Missing evidence');
    base.delivery.eligibility = { status: 'BLOCKED', reason, confirmable: true };
    base.quote = {
      ok: false,
      errors: [{ code: 'DELIVERY_UNRESOLVED', message: HUB_MESSAGES[reason], suggestions: [] }],
    };
    const actions = { ...callbacks(), onDeliverHere: vi.fn() };
    render(<DeliverySheet order={localFromSnapshot(base)} {...actions} />);
    const dialog = screen.getByRole('dialog');
    expect(screen.queryByRole('alert', { name: 'We do not deliver to this address' })).toBeNull();
    const alert = within(dialog).getByRole('alert', { name: 'Could not check this address' });
    expect(within(alert).getByText('Could not check this address')).toBeTruthy();
    expect(within(alert).getByText(UNCHECKED_WORDS)).toBeTruthy();
    expect(dialog.querySelector('.pos-delivery-details')?.firstElementChild).toBe(alert);
    // Pickup stays a choice, not the main action: the address may well be inside.
    expect(
      within(dialog).getByRole('button', { name: 'Change to pickup' }).className,
    ).not.toContain('ui-button-primary');
    fireEvent.click(within(alert).getByRole('button', { name: 'Deliver here' }));
    expect(actions.onDeliverHere).toHaveBeenCalledExactlyOnceWith(reason);
  },
);

it('note 9: Deliver here waits while the screen is busy', () => {
  const base = snapshot();
  if (!base.delivery) throw new Error('Missing evidence');
  base.delivery.eligibility = {
    status: 'BLOCKED',
    reason: 'LOCATION_UNRESOLVED',
    confirmable: true,
  };
  render(
    <DeliverySheet order={localFromSnapshot(base)} {...callbacks()} busy onDeliverHere={vi.fn()} />,
  );
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deliver here' }).disabled).toBe(
    true,
  );
});

it('note 9: an address staff confirmed on the map says so, with the zone fee', () => {
  const base = snapshot();
  if (!base.delivery) throw new Error('Missing evidence');
  base.delivery.eligibility = {
    status: 'MATCH',
    zoneId: 'synthetic',
    zoneName: 'Synthetic delivery area',
    feeCents: 300,
    minimumSubtotalCents: 1500,
    confirmedByStaff: true,
  };
  render(<DeliverySheet order={localFromSnapshot(base)} {...callbacks()} />);
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText(/Confirmed on the map by staff/)).toBeTruthy();
  expect(dialog.getByText('$3.00')).toBeTruthy();
  expect(screen.queryByRole('alert', { name: 'Could not check this address' })).toBeNull();
  expect(screen.queryByRole('alert', { name: 'We do not deliver to this address' })).toBeNull();
});

it('with no address chosen, an old BLOCKED verdict reads as "no address yet"', () => {
  const base = snapshot();
  if (!base.customer || !base.delivery) throw new Error('Missing fixture');
  const { address: _address, ...customer } = base.customer;
  base.customer = customer;
  base.delivery.eligibility = { status: 'BLOCKED', reason: 'LOCATION_UNRESOLVED' };
  render(<DeliverySheet order={localFromSnapshot(base)} {...callbacks()} />);
  const dialog = screen.getByRole('dialog');
  expect(
    within(dialog).getByText('No delivery address selected yet. Select one to check delivery.'),
  ).toBeTruthy();
  expect(dialog.textContent).not.toMatch(/do(es)? not deliver|could not be located/i);
});

it('an address inside the area has no alert and pickup stays a quiet button', () => {
  render(<DeliverySheet order={localFromSnapshot(snapshot())} {...callbacks()} />);
  const dialog = screen.getByRole('dialog');
  expect(dialog.querySelector('.pos-delivery-refused')).toBeNull();
  expect(within(dialog).getByRole('button', { name: 'Change to pickup' }).className).not.toContain(
    'ui-button-primary',
  );
});

it('with no address to deliver to, pickup and dine-in are the ways forward (owner, 2026-11-14)', () => {
  const base = snapshot();
  if (!base.customer) throw new Error('Missing customer');
  const { address: _address, ...customer } = base.customer;
  const { delivery: _delivery, ...rest } = base;
  const stuck: OrderSnapshot = {
    ...rest,
    customer,
    quote: {
      ok: false,
      errors: [
        {
          code: 'DELIVERY_UNRESOLVED',
          message: 'Select a saved delivery address',
          suggestions: [],
        },
      ],
    },
  };
  const actions = { ...callbacks(), onDineIn: vi.fn(), onContinue: vi.fn() };
  const view = render(<DeliverySheet order={localFromSnapshot(stuck)} {...actions} />);
  // An old "outside the area" verdict left from an earlier address is not shown without one.
  expect(screen.queryByRole('alert', { name: 'We do not deliver to this address' })).toBeNull();
  const stale: OrderSnapshot = { ...stuck };
  if (base.delivery)
    stale.delivery = {
      ...base.delivery,
      eligibility: { status: 'BLOCKED', reason: 'NO_DELIVERY' },
    };
  view.rerender(<DeliverySheet order={localFromSnapshot(stale)} {...actions} />);
  expect(screen.queryByRole('alert', { name: 'We do not deliver to this address' })).toBeNull();
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText(/Not a delivery\? Change it to pickup or dine-in/)).toBeTruthy();
  const pickup = dialog.getByRole('button', { name: 'Change to pickup' });
  const dineIn = dialog.getByRole('button', { name: 'Change to dine-in' });
  expect(pickup.className).toContain('ui-button-primary');
  expect(dineIn.className).toContain('ui-button-primary');
  // Delivery itself cannot go on without an address.
  expect(dialog.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
  fireEvent.click(dineIn);
  expect(actions.onDineIn).toHaveBeenCalledOnce();
  expect(actions.onPickup).not.toHaveBeenCalled();
});

it('offers dine-in only where the screen can do it, and keeps it quiet for a good address', () => {
  render(<DeliverySheet order={localFromSnapshot(snapshot())} {...callbacks()} />);
  expect(screen.queryByRole('button', { name: 'Change to dine-in' })).toBeNull();
  render(
    <DeliverySheet order={localFromSnapshot(snapshot())} {...callbacks()} onDineIn={vi.fn()} />,
  );
  expect(screen.getAllByRole('button', { name: 'Change to dine-in' })[0]?.className).not.toContain(
    'ui-button-primary',
  );
});

it('does not offer draft mutation actions on a sent delivery', () => {
  render(
    <DeliverySheet
      order={localFromSnapshot({ ...snapshot(), fulfillmentStatus: 'ACCEPTED' })}
      {...callbacks()}
    />,
  );
  expect(screen.queryByRole('button', { name: 'Change to pickup' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check address again' })).toBeNull();
});
