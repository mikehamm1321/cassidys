import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  DispatchBoard as Board,
  DispatchOrder,
  DispatchRunDetail,
  MapConfigResponse,
} from '@cassidys/contracts';
import { DispatchBoard } from '../src/dispatch/DispatchBoard';
import { getDispatchBoard, sendDispatchCommand } from '../src/api/dispatch';
import { getDriverRoster } from '../src/api/driver-shifts';
import { openDispatchBoardFeed } from '../src/api/realtime';
import { MAP_OFF_TEXT } from '../src/maps/MapPanel';
import { placeholderMenu } from '@cassidys/testing';
import type { DeliveryZone, NoDeliveryArea } from '../src/maps/types';
import { FAKE_TOKEN, fakeMap } from './maps-fake';

vi.mock('../src/api/dispatch', () => ({ getDispatchBoard: vi.fn(), sendDispatchCommand: vi.fn() }));
vi.mock('../src/api/driver-shifts', () => ({ getDriverRoster: vi.fn() }));
vi.mock('../src/api/realtime', () => ({ openDispatchBoardFeed: vi.fn() }));

const employeeId = '11111111-1111-4111-8111-111111111111',
  shiftId = '22222222-2222-4222-8222-222222222222',
  runId = '33333333-3333-4333-8333-333333333333';
const SHOP = { latitude: 36.9, longitude: -121.8 };
const zones: DeliveryZone[] = [
  {
    id: 'nearby',
    name: 'Nearby',
    feeCents: 300,
    minimumSubtotalCents: 0,
    active: true,
    shape: { kind: 'RADIUS_MILES', miles: 3, center: SHOP },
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
const at = (n: number) => ({ latitude: 36.9 + n / 100, longitude: -121.8 - n / 100 });
function order(n: number, positioned: boolean): DispatchOrder {
  return {
    id: `00000000-0000-4000-8000-00000000000${String(n)}`,
    revision: 4,
    displayNumber: 100 + n,
    businessDate: '2026-11-08',
    fulfillmentStatus: 'READY',
    paymentStatus: 'UNPAID',
    totalCents: 2005,
    promisedAt: null,
    lineCount: 1,
    note: null,
    customer: {
      name: `Guest ${String(n)}`,
      address: {
        label: 'Home',
        line1: `${String(n)} Test Street`,
        line2: '',
        city: 'Test',
        region: 'CA',
        postalCode: '95076',
        country: 'US',
        instructions: '',
      },
    },
    zone: { id: 'nearby', name: 'Nearby' },
    location: positioned
      ? {
          status: 'MATCH',
          coordinates: at(n),
          provider: 'test',
          precision: 'ROOFTOP',
          source: 'CACHE',
          stale: false,
          lookedUpAt: '2026-11-08T19:00:00Z',
          freshUntil: '2027-11-08T19:00:00Z',
        }
      : { status: 'UNRESOLVED', reason: 'NOT_CONFIGURED' },
  };
}
function run(): DispatchRunDetail {
  const five = { ...order(5, true), revision: 5, fulfillmentStatus: 'OUT_FOR_DELIVERY' as const };
  const six = { ...order(6, true), revision: 5, fulfillmentStatus: 'OUT_FOR_DELIVERY' as const };
  return {
    run: {
      id: runId,
      locationId: employeeId,
      shiftId,
      employeeId,
      version: 1,
      status: 'DEPARTED',
      departedAt: '2026-11-08T19:50:00Z',
      returnedAt: null,
      // Stop 1 is order 6, stop 2 is order 5.
      stops: [
        { orderId: five.id, position: 2, deliveredAt: null },
        { orderId: six.id, position: 1, deliveredAt: null },
      ],
    },
    orders: [five, six],
  };
}
function board(): Board {
  return {
    asOf: '2026-11-08T20:00:00Z',
    readyOrders: [order(1, true), order(2, true), order(3, false)],
    runs: [run()],
    truncated: { orders: false, runs: false },
  };
}

let mapConfig: MapConfigResponse;
let publishedMenu: ReturnType<typeof placeholderMenu> | undefined;
beforeEach(() => {
  publishedMenu = undefined;
  vi.clearAllMocks();
  localStorage.clear();
  mapConfig = { map: { provider: 'mapbox', publicToken: FAKE_TOKEN }, shop: SHOP };
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) =>
      Promise.resolve(
        input === '/v1/map-config'
          ? new Response(JSON.stringify(mapConfig), { status: 200 })
          : input === '/v1/menu' && publishedMenu
            ? new Response(
                JSON.stringify({
                  menuVersionId: '66666666-6666-4666-8666-666666666666',
                  version: 1,
                  document: publishedMenu,
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              )
            : new Response('{}', { status: 404 }),
      ),
    ),
  );
  vi.mocked(getDispatchBoard).mockResolvedValue(board());
  vi.mocked(getDriverRoster).mockResolvedValue({
    drivers: [
      {
        employeeId,
        name: 'Driver One',
        eligible: true,
        shift: { id: shiftId, version: 1, availability: 'AVAILABLE', activeRunId: runId },
      },
      {
        employeeId: '44444444-4444-4444-8444-444444444444',
        name: 'Driver Two',
        eligible: true,
        shift: {
          id: '55555555-5555-4555-8555-555555555555',
          version: 1,
          availability: 'AVAILABLE',
        },
      },
    ],
    truncated: false,
  });
  vi.mocked(openDispatchBoardFeed).mockReturnValue({ close: vi.fn() });
  vi.mocked(sendDispatchCommand).mockResolvedValue({ runId, version: 1 });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
function mount(
  given: {
    zones?: readonly DeliveryZone[] | undefined;
    noDeliveryAreas?: readonly NoDeliveryArea[] | undefined;
  } = { zones },
) {
  const map = fakeMap({ loadAutomatically: true });
  render(
    wrap(
      <DispatchBoard
        employeeId={employeeId}
        deviceId="device"
        locationId="location"
        onBack={vi.fn()}
        zones={given.zones}
        noDeliveryAreas={given.noDeliveryAreas}
        mapLoader={map.loader}
      />,
    ),
  );
  return map;
}
const mapList = () => within(screen.getByRole('list', { name: 'Dispatch map list' }));
const pin = (n: number) =>
  screen.getByRole('button', { name: new RegExp(`^Map pin #${String(n)}`) });

it('pins every open delivery with a position, by state, and lists the rest under Not on the map', async () => {
  const map = mount();
  await screen.findByRole('button', { name: /^Map pin #101/ });
  const pins = screen.getAllByRole('button', { name: /^Map pin/ });
  expect(pins.map((p) => p.getAttribute('aria-label')?.split(',')[0])).toEqual([
    'Map pin #101',
    'Map pin #102',
    'Map pin #105',
    'Map pin #106',
  ]);
  expect(pin(101).classList.contains('pos-status-ready')).toBe(true);
  expect(pin(105).classList.contains('pos-status-out_for_delivery')).toBe(true);
  const button = map.view.markers.find((m) => m.element === pin(102));
  expect(button?.position).toEqual([at(2).longitude, at(2).latitude]);
  expect(map.view.zones.map((z) => z.id)).toEqual(['nearby']);
  // The rows say the state in words too.
  expect(mapList().getByRole('button', { name: /#101/ }).textContent).toContain('Ready');
  expect(mapList().getByRole('button', { name: /#105/ }).textContent).toContain('On the road');
  const unplaced = within(screen.getByRole('list', { name: 'Not on the map' }));
  expect(unplaced.getAllByRole('button').map((b) => b.textContent)).toEqual([
    '#103Ready3 Test Street, Test',
  ]);
});

it('joins the next run’s stops in their order, and a run’s stops by stop number', async () => {
  const map = mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Add #102' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add #101' }));
  expect(map.view.route).toEqual([
    [at(2).longitude, at(2).latitude],
    [at(1).longitude, at(1).latitude],
  ]);
  expect(pin(102).textContent).toBe('1');
  expect(pin(101).textContent).toBe('2');
  // Reordering the run reorders the line.
  fireEvent.click(screen.getByRole('button', { name: 'Move #101 earlier' }));
  expect(map.view.route[0]).toEqual([at(1).longitude, at(1).latitude]);
  expect(pin(101).textContent).toBe('1');

  fireEvent.click(screen.getByRole('button', { name: 'Show Driver One’s stops' }));
  expect(map.view.route).toEqual([
    [at(6).longitude, at(6).latitude],
    [at(5).longitude, at(5).latitude],
  ]);
  expect(pin(106).getAttribute('aria-label')).toBe('Map pin #106, stop 1, 6 Test Street, Test');
  expect(mapList().getAllByRole('button')[0]?.textContent).toMatch(/^Stop 1#106/);
  fireEvent.click(screen.getByRole('button', { name: 'Show next run' }));
  expect(pin(101).textContent).toBe('1');
});

it('picking a pin or its row does what the order’s Add button does, and nothing more', async () => {
  mount();
  await screen.findByRole('button', { name: /^Map pin #101/ });
  fireEvent.click(pin(102));
  expect(screen.getByRole('heading', { name: 'Next run · 1/3 stops' })).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add #102' }).disabled).toBe(true);
  // Again: no second copy, as with the disabled Add button.
  fireEvent.click(pin(102));
  expect(screen.getByRole('heading', { name: 'Next run · 1/3 stops' })).toBeTruthy();
  fireEvent.click(within(screen.getByRole('list', { name: 'Not on the map' })).getByRole('button'));
  expect(screen.getByRole('heading', { name: 'Next run · 2/3 stops' })).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add #103' }).disabled).toBe(true);
  // A pin already on the road selects nothing: there is no card action for it here.
  fireEvent.click(pin(105));
  expect(screen.getByRole('heading', { name: 'Next run · 2/3 stops' })).toBeTruthy();
  expect(pin(105).getAttribute('aria-pressed')).toBe('true');
  // The same departure as the cards would build: still needs a driver and review.
  fireEvent.click(screen.getByRole('button', { name: 'Choose Driver Two' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review departure' }));
  expect(sendDispatchCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm departure' }));
  await vi.waitFor(() => {
    expect(sendDispatchCommand).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(sendDispatchCommand).mock.calls[0]?.[0].command).toMatchObject({
    type: 'DEPART',
    stops: [
      { orderId: order(2, true).id, expectedRevision: 4 },
      { orderId: order(3, false).id, expectedRevision: 4 },
    ],
  });
});

it('keeps the board whole with no map: the quiet line and the same list', async () => {
  mapConfig = { map: null, shop: null };
  const map = mount();
  expect(await screen.findByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(map.loader).not.toHaveBeenCalled();
  expect(screen.queryByRole('list', { name: 'Dispatch map key' })).toBeNull();
  expect(mapList().getAllByRole('button')).toHaveLength(4);
  fireEvent.click(mapList().getByRole('button', { name: /#101/ }));
  expect(screen.getByRole('heading', { name: 'Next run · 1/3 stops' })).toBeTruthy();
});

const mapKey = () => screen.queryByRole('list', { name: 'Dispatch map key' });

it('draws the active no-delivery shapes it was handed, as their own kind, and names them', async () => {
  const map = mount({ zones, noDeliveryAreas });
  await screen.findByRole('button', { name: /^Map pin #101/ });
  expect(map.view.zones.map((z) => z.id)).toEqual(['nearby']);
  expect(map.view.noDelivery.map((a) => a.id)).toEqual(['creek']);
  expect(
    within(mapKey() ?? document.body)
      .getAllByRole('listitem')
      .map((item) => item.textContent),
  ).toEqual(['Delivery area', 'No delivery: Creek pocket']);
});

it('draws the published no-delivery shapes when the board was not handed them', async () => {
  publishedMenu = placeholderMenu();
  publishedMenu.delivery.zones = zones;
  publishedMenu.delivery.noDeliveryAreas = noDeliveryAreas;
  const map = mount({});
  await screen.findByRole('button', { name: /^Map pin #101/ });
  await vi.waitFor(() => {
    expect(map.view.noDelivery.map((a) => a.id)).toEqual(['creek']);
  });
  expect(map.view.zones.map((z) => z.id)).toEqual(['nearby']);
  expect(mapKey()?.textContent).toContain('No delivery: Creek pocket');
});

it('draws no no-delivery shapes and no key when the menu has none', async () => {
  const map = mount();
  await screen.findByRole('button', { name: /^Map pin #101/ });
  expect(map.view.noDelivery).toEqual([]);
  expect(mapKey()).toBeNull();
});

it('keeps the token out of the page and the console', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  );
  mount();
  await screen.findByRole('button', { name: /^Map pin #101/ });
  expect(document.body.innerHTML).not.toContain(FAKE_TOKEN);
  for (const spy of spies)
    for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(FAKE_TOKEN);
});
