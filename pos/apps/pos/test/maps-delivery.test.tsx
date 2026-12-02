import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { placeholderMenu } from '@cassidys/testing';
import {
  OrderSnapshotSchema,
  type CustomerInput,
  type MapConfigResponse,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { CustomerEditor } from '../src/customers/CustomerEditor';
import { SUGGEST_DEBOUNCE_MS } from '../src/customers/StreetField';
import { forgetPickedPosition } from '../src/maps/pickedPosition';
import { MAP_OFF_TEXT } from '../src/maps/MapPanel';
import type { DeliveryZone, NoDeliveryArea } from '../src/maps/types';
import { DeliverySheet } from '../src/order/DeliverySheet';
import { localFromSnapshot } from '../src/sync';
import { draftSnapshot } from './fake-hub';
import { FAKE_TOKEN, fakeMap } from './maps-fake';

const ADDRESS_ID = '22222222-2222-4222-8222-222222222222';
const SHOP = { latitude: 36.9, longitude: -121.8 };
const HUB_POSITION = { latitude: 36.97, longitude: -121.9 };
const PICKED_POSITION = { latitude: 36.95, longitude: -121.85 };
const zones: DeliveryZone[] = [
  {
    id: 'synthetic',
    name: 'Synthetic delivery area',
    feeCents: 300,
    minimumSubtotalCents: 1500,
    active: true,
    shape: { kind: 'RADIUS_MILES', miles: 4, center: SHOP },
  },
];
const noDeliveryAreas: NoDeliveryArea[] = [
  {
    id: 'creek',
    name: 'Creek pocket',
    active: true,
    points: [
      [-121.82, 36.88],
      [-121.79, 36.88],
      [-121.79, 36.9],
    ],
  },
  {
    id: 'old',
    name: 'Old closure',
    active: false,
    points: [
      [-121.86, 36.93],
      [-121.84, 36.93],
      [-121.84, 36.95],
    ],
  },
];

function snapshot(location: 'MATCH' | 'UNRESOLVED'): OrderSnapshot {
  return {
    ...OrderSnapshotSchema.parse(draftSnapshot({ type: 'DELIVERY' })),
    customer: {
      customerId: '11111111-1111-4111-8111-111111111111',
      customerVersion: 1,
      name: 'Synthetic',
      flags: [],
      address: {
        id: ADDRESS_ID,
        label: 'Home',
        line1: '100 Synthetic Street',
        line2: '',
        city: 'Testville',
        region: 'CA',
        postalCode: '95076',
        country: 'US',
        primary: true,
        instructions: '',
      },
    },
    delivery: {
      menuVersionId: '33333333-3333-4333-8333-333333333333',
      checkedAt: '2026-11-08T20:00:00Z',
      eligibility:
        location === 'MATCH'
          ? {
              status: 'MATCH',
              zoneId: 'synthetic',
              zoneName: 'Synthetic delivery area',
              feeCents: 300,
              minimumSubtotalCents: 1500,
            }
          : { status: 'BLOCKED', reason: 'LOCATION_UNRESOLVED' },
      location:
        location === 'MATCH'
          ? {
              status: 'MATCH',
              coordinates: HUB_POSITION,
              provider: 'test',
              precision: 'ROOFTOP',
              source: 'PROVIDER',
              stale: false,
              lookedUpAt: '2026-11-08T20:00:00Z',
              freshUntil: '2027-11-08T20:00:00Z',
            }
          : { status: 'UNRESOLVED', reason: 'NOT_CONFIGURED' },
      notices: [],
    },
  };
}

interface Sent {
  method: string;
  url: string;
  body: string | undefined;
}
let sent: Sent[] = [];
let mapConfig: MapConfigResponse = {
  map: { provider: 'mapbox', publicToken: FAKE_TOKEN },
  shop: SHOP,
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  sent = [];
  mapConfig = { map: { provider: 'mapbox', publicToken: FAKE_TOKEN }, shop: SHOP };
  forgetPickedPosition();
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? init.body : undefined;
      sent.push({ method: init?.method ?? 'GET', url: input, body });
      if (input === '/v1/map-config') return Promise.resolve(json(mapConfig));
      if (input === '/v1/address-suggestions')
        return Promise.resolve(
          json({
            status: 'OK',
            suggestions: [
              {
                line1: '100 Synthetic Street',
                city: 'Testville',
                region: 'CA',
                postalCode: '95076',
                coordinates: PICKED_POSITION,
              },
            ],
          }),
        );
      return Promise.resolve(json({ error: { code: 'NOT_FOUND', message: 'No' } }, 404));
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const callbacks = () => ({
  busy: false,
  onClose: vi.fn(),
  onCustomer: vi.fn(),
  onRecheck: vi.fn(),
  onPickup: vi.fn(),
});
function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** The customer form as the sheet uses it, keeping the latest draft (what a save would send). */
let draft: CustomerInput | undefined;
function Editor() {
  const [value, setValue] = useState<CustomerInput>({
    name: 'Synthetic',
    notes: '',
    flags: [],
    phones: [],
    addresses: [
      {
        id: ADDRESS_ID,
        label: 'Home',
        line1: '',
        line2: '',
        city: 'Testville',
        region: 'CA',
        postalCode: '',
        country: 'US',
        instructions: '',
        primary: true,
      },
    ],
  });
  draft = value;
  return (
    <CustomerEditor
      value={value}
      disabled={false}
      onChange={(next) => {
        draft = next;
        setValue(next);
      }}
    />
  );
}

async function pickSuggestion() {
  fireEvent.change(screen.getByLabelText('Address 1 Street address'), {
    target: { value: '100 Syn' },
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SUGGEST_DEBOUNCE_MS + 10);
  });
  fireEvent.click(await screen.findByRole('option', { name: /100 Synthetic Street/ }));
}
const pinButton = () => screen.queryByRole('button', { name: /^Map pin Delivery address/ });

it('pins the hub position, not the picked suggestion, when the hub has located the address', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(wrap(<Editor />));
  await pickSuggestion();
  const map = fakeMap({ loadAutomatically: true });
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('MATCH'))}
        zones={zones}
        mapLoader={map.loader}
        {...callbacks()}
      />,
    ),
  );
  await vi.waitFor(() => {
    expect(pinButton()).toBeTruthy();
  });
  const marker = map.view.markers.find((m) => m.element.tagName === 'BUTTON');
  expect(marker?.position).toEqual([HUB_POSITION.longitude, HUB_POSITION.latitude]);
  expect(map.view.zones.map((z) => z.id)).toEqual(['synthetic']);
  // The fee and zone are the hub's answer, shown as before.
  const dialog = within(screen.getByRole('dialog', { name: 'Delivery details' }));
  expect(dialog.getByText('Synthetic delivery area')).toBeTruthy();
  expect(dialog.getByText('$3.00')).toBeTruthy();
  expect(screen.queryByText(/picked suggestion/)).toBeNull();
});

it('pins the picked suggestion until the hub has a position, and a hand edit drops it', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(wrap(<Editor />));
  await pickSuggestion();
  expect(draft?.addresses[0]).toMatchObject({ line1: '100 Synthetic Street', postalCode: '95076' });
  const map = fakeMap({ loadAutomatically: true });
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('UNRESOLVED'))}
        zones={zones}
        mapLoader={map.loader}
        {...callbacks()}
      />,
    ),
  );
  await vi.waitFor(() => {
    expect(pinButton()).toBeTruthy();
  });
  const marker = map.view.markers.find((m) => m.element.tagName === 'BUTTON');
  expect(marker?.position).toEqual([PICKED_POSITION.longitude, PICKED_POSITION.latitude]);
  expect(screen.getByText(/picked suggestion/)).toBeTruthy();
  expect(screen.queryByText('No position for this address yet')).toBeNull();

  // The cashier corrects the street by hand: the suggestion's pin is gone.
  fireEvent.change(screen.getByLabelText('Address 1 Street address'), {
    target: { value: '100 Synthetic Street East' },
  });
  await vi.waitFor(() => {
    expect(pinButton()).toBeNull();
  });
  expect(screen.getByText('No position for this address yet')).toBeTruthy();
  expect(screen.queryByText(/picked suggestion/)).toBeNull();
});

it('does not use a picked position for an address that reads differently', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(wrap(<Editor />));
  await pickSuggestion();
  const other = snapshot('UNRESOLVED');
  if (other.customer?.address) other.customer.address.line1 = '200 Synthetic Street';
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(other)}
        zones={zones}
        mapLoader={fakeMap({ loadAutomatically: true }).loader}
        {...callbacks()}
      />,
    ),
  );
  expect(await screen.findByText('No position for this address yet')).toBeTruthy();
  expect(pinButton()).toBeNull();
});

it('never sends the position to the hub: only the typed text and the map settings request', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(wrap(<Editor />));
  await pickSuggestion();
  const map = fakeMap({ loadAutomatically: true });
  const actions = callbacks();
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('UNRESOLVED'))}
        zones={zones}
        mapLoader={map.loader}
        {...actions}
      />,
    ),
  );
  await vi.waitFor(() => {
    expect(pinButton()).toBeTruthy();
  });
  fireEvent.click(screen.getByRole('button', { name: /^Map pin Delivery address/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Delivery address/ }));
  expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
    'POST /v1/address-suggestions',
    'GET /v1/map-config',
  ]);
  expect(sent[0]?.body).toBe(JSON.stringify({ text: '100 Syn' }));
  expect(sent[1]?.body).toBeUndefined();
  for (const request of sent) {
    expect(request.body ?? '').not.toMatch(/latitude|longitude|coordinates/);
    expect(request.url).not.toMatch(/36\.95|121\.85/);
  }
  // What the sheet would save carries no position either.
  expect(JSON.stringify(draft)).not.toMatch(/latitude|longitude|coordinates/);
  // Selecting the pin or its row is not a command.
  expect(actions.onRecheck).not.toHaveBeenCalled();
  expect(actions.onCustomer).not.toHaveBeenCalled();
});

it('is fully usable with no map token: the quiet line, the hub answer and every action', async () => {
  mapConfig = { map: null, shop: SHOP };
  const map = fakeMap();
  const actions = callbacks();
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('MATCH'))}
        mapLoader={map.loader}
        onContinue={vi.fn()}
        {...actions}
      />,
    ),
  );
  expect(await screen.findByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(map.loader).not.toHaveBeenCalled();
  // No zones asked for when there is nothing to draw on, and no key without a map.
  expect(screen.queryByRole('list', { name: 'Delivery map key' })).toBeNull();
  expect(sent.map((s) => s.url)).toEqual(['/v1/map-config']);
  const dialog = within(screen.getByRole('dialog', { name: 'Delivery details' }));
  expect(dialog.getByText('Synthetic delivery area')).toBeTruthy();
  expect(dialog.getByRole('button', { name: /^Delivery address/ })).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: 'Check address again' }));
  fireEvent.click(dialog.getByRole('button', { name: 'Change to pickup' }));
  fireEvent.click(dialog.getByRole('button', { name: 'Select customer / address' }));
  expect(actions.onRecheck).toHaveBeenCalledOnce();
  expect(actions.onPickup).toHaveBeenCalledOnce();
  expect(actions.onCustomer).toHaveBeenCalledOnce();
});

it('treats a failed map settings request as no map, with no error shown', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new TypeError('offline'))),
  );
  const map = fakeMap();
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('MATCH'))}
        mapLoader={map.loader}
        {...callbacks()}
      />,
    ),
  );
  expect(await screen.findByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(map.loader).not.toHaveBeenCalled();
});

it('draws the published zones when the sheet was not handed them', async () => {
  const menu = placeholderMenu();
  menu.delivery.zones = zones;
  const base = vi.mocked(fetch).getMockImplementation();
  if (!base) throw new Error('fetch stub missing');
  vi.mocked(fetch).mockImplementation((input, init) =>
    input === '/v1/menu'
      ? Promise.resolve(
          json({
            menuVersionId: '33333333-3333-4333-8333-333333333333',
            version: 1,
            document: menu,
          }),
        )
      : base(input, init),
  );
  const map = fakeMap({ loadAutomatically: true });
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('MATCH'))}
        mapLoader={map.loader}
        {...callbacks()}
      />,
    ),
  );
  await vi.waitFor(() => {
    expect(map.view.zones.map((z) => z.id)).toEqual(['synthetic']);
  });
  expect(pinButton()).toBeTruthy();
});

const servePublishedMenu = (menu: ReturnType<typeof placeholderMenu>) => {
  const base = vi.mocked(fetch).getMockImplementation();
  if (!base) throw new Error('fetch stub missing');
  vi.mocked(fetch).mockImplementation((input, init) =>
    input === '/v1/menu'
      ? Promise.resolve(
          json({
            menuVersionId: '33333333-3333-4333-8333-333333333333',
            version: 1,
            document: menu,
          }),
        )
      : base(input, init),
  );
};

it('draws the published no-delivery shapes that are switched on and names them under the map', async () => {
  const menu = placeholderMenu();
  menu.delivery.zones = zones;
  menu.delivery.noDeliveryAreas = noDeliveryAreas;
  servePublishedMenu(menu);
  const map = fakeMap({ loadAutomatically: true });
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('MATCH'))}
        mapLoader={map.loader}
        {...callbacks()}
      />,
    ),
  );
  await vi.waitFor(() => {
    expect(map.view.noDelivery.map((a) => a.id)).toEqual(['creek']);
  });
  expect(map.view.zones.map((z) => z.id)).toEqual(['synthetic']);
  const key = within(await screen.findByRole('list', { name: 'Delivery map key' }));
  expect(key.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    'Delivery area',
    'No delivery: Creek pocket',
  ]);
  // One read of the menu serves both kinds.
  expect(vi.mocked(fetch).mock.calls.filter(([input]) => input === '/v1/menu')).toHaveLength(1);
});

it('draws a published menu without the field as before: zones only and no key', async () => {
  const menu = placeholderMenu();
  menu.delivery.zones = zones;
  delete menu.delivery.noDeliveryAreas;
  servePublishedMenu(menu);
  const map = fakeMap({ loadAutomatically: true });
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('MATCH'))}
        mapLoader={map.loader}
        {...callbacks()}
      />,
    ),
  );
  await vi.waitFor(() => {
    expect(map.view.zones.map((z) => z.id)).toEqual(['synthetic']);
  });
  expect(map.view.noDelivery).toEqual([]);
  expect(screen.queryByRole('list', { name: 'Delivery map key' })).toBeNull();
});

it('draws the no-delivery shapes the sheet was handed, without asking for the menu', async () => {
  const map = fakeMap({ loadAutomatically: true });
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('MATCH'))}
        zones={zones}
        noDeliveryAreas={noDeliveryAreas}
        mapLoader={map.loader}
        {...callbacks()}
      />,
    ),
  );
  await vi.waitFor(() => {
    expect(map.view.noDelivery.map((a) => a.id)).toEqual(['creek']);
  });
  expect(sent.map((s) => s.url)).not.toContain('/v1/menu');
});

it('still draws the map, with no zones, when the menu cannot be read', async () => {
  const map = fakeMap({ loadAutomatically: true });
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('MATCH'))}
        mapLoader={map.loader}
        {...callbacks()}
      />,
    ),
  );
  await vi.waitFor(() => {
    expect(pinButton()).toBeTruthy();
  });
  await vi.waitFor(() => {
    expect(sent.map((s) => s.url)).toContain('/v1/menu');
  });
  expect(map.view.zones).toEqual([]);
  expect(map.view.noDelivery).toEqual([]);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps the token out of the page and the console', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  );
  const map = fakeMap({ loadAutomatically: true });
  render(
    wrap(
      <DeliverySheet
        order={localFromSnapshot(snapshot('MATCH'))}
        zones={zones}
        mapLoader={map.loader}
        {...callbacks()}
      />,
    ),
  );
  await vi.waitFor(() => {
    expect(pinButton()).toBeTruthy();
  });
  expect(map.create.mock.calls[0]?.[0].token).toBe(FAKE_TOKEN);
  expect(document.body.innerHTML).not.toContain(FAKE_TOKEN);
  for (const spy of spies)
    for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(FAKE_TOKEN);
});
