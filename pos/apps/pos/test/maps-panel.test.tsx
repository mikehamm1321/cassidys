import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MapPanel, MAP_OFF_TEXT, MAP_TIMEOUT_MS, type MapPanelProps } from '../src/maps/MapPanel';
import type { DeliveryZone, MapPin, NoDeliveryArea } from '../src/maps/types';
import { FAKE_TOKEN, fakeMap } from './maps-fake';

const shop = { latitude: 36.9, longitude: -121.8 };
const zones: DeliveryZone[] = [
  {
    id: 'near',
    name: 'Near',
    feeCents: 300,
    minimumSubtotalCents: 0,
    active: true,
    shape: { kind: 'RADIUS_MILES', miles: 3, center: shop },
  },
  {
    id: 'far',
    name: 'Far',
    feeCents: 500,
    minimumSubtotalCents: 0,
    active: true,
    shape: {
      kind: 'POLYGON',
      points: [
        [-121.9, 36.8],
        [-121.7, 36.8],
        [-121.7, 37.0],
      ],
    },
  },
  // No geometry to draw: listed by the hub, never drawn here.
  {
    id: 'zips',
    name: 'Zips',
    feeCents: 400,
    minimumSubtotalCents: 0,
    active: true,
    shape: { kind: 'ZIP_CODES', zips: ['95000'], country: 'US' },
  },
  {
    id: 'nocenter',
    name: 'No centre',
    feeCents: 400,
    minimumSubtotalCents: 0,
    active: true,
    shape: { kind: 'RADIUS_MILES', miles: 2 },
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
    id: 'hill',
    name: 'Hill road',
    active: true,
    points: [
      [-121.76, 36.93],
      [-121.74, 36.93],
      [-121.74, 36.95],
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
const pins: MapPin[] = [
  {
    id: 'a',
    label: '#101',
    kind: 'ready',
    state: 'Ready',
    address: '1 Test Street, Testville',
    position: { latitude: 36.91, longitude: -121.81 },
  },
  {
    id: 'b',
    label: '#102',
    kind: 'ready',
    state: 'Ready',
    address: '2 Test Street, Testville',
    position: { latitude: 36.92, longitude: -121.82 },
  },
  {
    id: 'c',
    label: '#103',
    kind: 'ready',
    state: 'Ready',
    address: '3 Test Street, Testville',
    position: null,
  },
];

let online: PropertyDescriptor | undefined;
beforeEach(() => {
  online = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
});
afterEach(() => {
  if (online) Object.defineProperty(Navigator.prototype, 'onLine', online);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const setOnline = (value: boolean) => {
  Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => value });
};

function mount(overrides: Partial<MapPanelProps> = {}) {
  const map = fakeMap();
  const onSelectPin = vi.fn();
  const props: MapPanelProps = {
    label: 'Delivery map',
    token: FAKE_TOKEN,
    shop,
    zones,
    pins,
    onSelectPin,
    loader: map.loader,
    ...overrides,
  };
  const result = render(<MapPanel {...props} />);
  return { ...result, map, onSelectPin, props };
}
async function loaded(map: ReturnType<typeof fakeMap>) {
  await act(async () => {
    await Promise.resolve();
  });
  await act(() => {
    map.view.emit('load');
    return Promise.resolve();
  });
}
const list = () => within(screen.getByRole('list', { name: 'Delivery map list' }));

it('hands the token, style, zones, pins and route to the map and lists the same rows', async () => {
  const { map } = mount({ route: ['b', 'a'] });
  await loaded(map);
  expect(map.loader).toHaveBeenCalledOnce();
  const options = map.create.mock.calls[0]?.[0];
  expect(options?.token).toBe(FAKE_TOKEN);
  expect(options?.style).toBe('mapbox://styles/mapbox/streets-v12');
  // Two zones have geometry: the 64-point circle (closed) and the triangle (closed).
  expect(map.view.zones.map((z) => z.id)).toEqual(['near', 'far']);
  expect(map.view.zones[0]?.ring).toHaveLength(65);
  expect(map.view.zones[1]?.ring).toHaveLength(4);
  // The route in its order, longitude first.
  expect(map.view.route).toEqual([
    [-121.82, 36.92],
    [-121.81, 36.91],
  ]);
  // Two pins with positions are markers (plus the shop, which is not a button).
  const pinButtons = screen.getAllByRole('button', { name: /^Map pin/ });
  expect(pinButtons.map((b) => b.getAttribute('aria-label'))).toEqual([
    'Map pin #102, stop 1, 2 Test Street, Testville',
    'Map pin #101, stop 2, 1 Test Street, Testville',
  ]);
  expect(pinButtons.map((b) => b.textContent)).toEqual(['1', '2']);
  expect(screen.getByRole('img', { name: 'Shop' })).toBeTruthy();
  // The view covers the shop, the zones and the pins.
  const fit = map.view.fits[map.view.fits.length - 1] ?? [];
  expect(fit).toContainEqual([-121.8, 36.9]);
  expect(fit).toContainEqual([-121.81, 36.91]);
  expect(fit).toContainEqual([-121.9, 36.8]);
  expect(fit.length).toBeGreaterThan(65);
  // The list: route stops first, in order, then the rest; the unplaced one is labelled.
  const rows = list().getAllByRole('button');
  expect(rows.map((r) => r.textContent)).toEqual([
    'Stop 1#102Ready2 Test Street, Testville',
    'Stop 2#101Ready1 Test Street, Testville',
  ]);
  const unplaced = within(screen.getByRole('list', { name: 'Not on the map' }));
  expect(unplaced.getByRole('button').textContent).toBe('#103Ready3 Test Street, Testville');
  expect(screen.queryByText(MAP_OFF_TEXT)).toBeNull();
});

it('selects in both directions: a row lights its pin and a pin lights its row', async () => {
  const { map, onSelectPin } = mount();
  await loaded(map);
  const row = list().getByRole('button', { name: /#101/ });
  fireEvent.click(row);
  expect(onSelectPin).toHaveBeenLastCalledWith('a');
  expect(row.getAttribute('aria-pressed')).toBe('true');
  const pinA = screen.getByRole('button', { name: /^Map pin #101/ });
  expect(pinA.getAttribute('aria-pressed')).toBe('true');
  expect(pinA.classList.contains('is-selected')).toBe(true);

  const pinB = screen.getByRole('button', { name: /^Map pin #102/ });
  fireEvent.click(pinB);
  expect(onSelectPin).toHaveBeenLastCalledWith('b');
  expect(pinB.getAttribute('aria-pressed')).toBe('true');
  expect(pinA.getAttribute('aria-pressed')).toBe('false');
  expect(list().getByRole('button', { name: /#102/ }).getAttribute('aria-pressed')).toBe('true');
  expect(row.getAttribute('aria-pressed')).toBe('false');
});

it('moves through the list with the arrow keys and picks with Enter', async () => {
  const { map, onSelectPin } = mount();
  await loaded(map);
  const rows = screen.getAllByRole('button', { name: /^#10/ });
  expect(rows).toHaveLength(3);
  const press = (key: string) => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key });
  };
  rows[0]?.focus();
  press('ArrowDown');
  expect(document.activeElement).toBe(rows[1]);
  press('ArrowDown');
  expect(document.activeElement).toBe(rows[2]);
  press('ArrowUp');
  expect(document.activeElement).toBe(rows[1]);
  press('Home');
  expect(document.activeElement).toBe(rows[0]);
  press('End');
  expect(document.activeElement).toBe(rows[2]);
  press('Enter');
  expect(onSelectPin).toHaveBeenLastCalledWith('c');
});

it('with no token shows the quiet line and the list, and never loads the library', () => {
  const { map, onSelectPin } = mount({ token: null });
  expect(screen.getByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(map.loader).not.toHaveBeenCalled();
  fireEvent.click(list().getByRole('button', { name: /#101/ }));
  expect(onSelectPin).toHaveBeenCalledWith('a');
});

it('waits quietly while the settings are on their way', () => {
  const { map } = mount({ token: undefined });
  expect(screen.queryByText(MAP_OFF_TEXT)).toBeNull();
  expect(map.loader).not.toHaveBeenCalled();
  expect(list().getAllByRole('button')).toHaveLength(2);
});

it('falls back when the library fails to load, and does not try again', async () => {
  const map = fakeMap();
  map.loader.mockRejectedValue(new Error('chunk failed'));
  const { rerender, props } = mount({ loader: map.loader });
  await screen.findByText(MAP_OFF_TEXT);
  rerender(<MapPanel {...props} pins={pins.slice(0, 1)} />);
  expect(map.loader).toHaveBeenCalledOnce();
  expect(list().getAllByRole('button')).toHaveLength(1);
});

it('falls back when the device cannot draw maps (no WebGL)', async () => {
  const map = fakeMap({ createThrows: true });
  mount({ loader: map.loader });
  await screen.findByText(MAP_OFF_TEXT);
  expect(map.create).toHaveBeenCalledOnce();
  expect(list().getAllByRole('button')).toHaveLength(2);
});

it('falls back on a map error before load (style or tiles) and removes the map', async () => {
  const { map, rerender, props } = mount();
  await act(async () => {
    await Promise.resolve();
  });
  await act(() => {
    map.view.emit('error');
    return Promise.resolve();
  });
  expect(screen.getByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(map.view.removed).toBe(true);
  expect(screen.queryByRole('button', { name: /^Map pin/ })).toBeNull();
  rerender(<MapPanel {...props} route={['a']} />);
  expect(map.loader).toHaveBeenCalledOnce();
  expect(map.create).toHaveBeenCalledOnce();
  expect(list().getAllByRole('button')).toHaveLength(2);
});

it('falls back on a map error after load too', async () => {
  const { map } = mount();
  await loaded(map);
  expect(screen.getAllByRole('button', { name: /^Map pin/ })).toHaveLength(2);
  await act(() => {
    map.view.emit('error');
    return Promise.resolve();
  });
  expect(screen.getByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(map.view.removed).toBe(true);
});

it('falls back at once when the browser is offline, without loading anything', () => {
  setOnline(false);
  const { map } = mount();
  expect(screen.getByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(map.loader).not.toHaveBeenCalled();
});

it('falls back when the browser goes offline before the map has drawn', async () => {
  const { map } = mount();
  await act(async () => {
    await Promise.resolve();
  });
  await act(() => {
    window.dispatchEvent(new Event('offline'));
    return Promise.resolve();
  });
  expect(screen.getByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(map.view.removed).toBe(true);
});

it('does not give up on a map while the screen is hidden: the 8 seconds count once it shows', async () => {
  // A browser draws nothing in a hidden tab, so a map started there cannot have drawn yet.
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  try {
    const { map } = mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MAP_TIMEOUT_MS * 3);
    });
    expect(screen.queryByText(MAP_OFF_TEXT)).toBeNull();
    expect(map.view.removed).toBe(false);
    visibility.mockReturnValue('visible');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MAP_TIMEOUT_MS * 2);
    });
    expect(screen.getByText(MAP_OFF_TEXT)).toBeTruthy();
    expect(map.view.removed).toBe(true);
  } finally {
    visibility.mockRestore();
  }
});

it('falls back when nothing has drawn after 8 seconds, and calls nothing again', async () => {
  vi.useFakeTimers();
  const { map } = mount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(MAP_TIMEOUT_MS - 1);
  });
  expect(MAP_TIMEOUT_MS).toBe(8000);
  expect(screen.queryByText(MAP_OFF_TEXT)).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(screen.getByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(map.view.removed).toBe(true);
  // A late load changes nothing.
  await act(() => {
    map.view.emit('load');
    return Promise.resolve();
  });
  expect(screen.getByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(map.view.markers).toHaveLength(0);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(map.loader).toHaveBeenCalledOnce();
  expect(map.create).toHaveBeenCalledOnce();
});

it('keeps the token out of the page, the console and any error', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  );
  const first = mount();
  await loaded(first.map);
  expect(document.body.innerHTML).not.toContain(FAKE_TOKEN);
  first.unmount();
  const failing = fakeMap({ createThrows: true });
  mount({ loader: failing.loader });
  await screen.findByText(MAP_OFF_TEXT);
  const rejecting = fakeMap();
  rejecting.loader.mockRejectedValue(new Error('chunk failed'));
  mount({ loader: rejecting.loader });
  await act(async () => {
    await Promise.resolve();
  });
  expect(document.body.innerHTML).not.toContain(FAKE_TOKEN);
  for (const spy of spies)
    for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(FAKE_TOKEN);
});

const legend = () => screen.queryByRole('list', { name: 'Delivery map key' });

it('hands the active no-delivery shapes to the map as their own kind and names them in a key', async () => {
  const { map } = mount({ noDeliveryAreas });
  await loaded(map);
  // Their own kind: never mixed into the delivery zones.
  expect(map.view.zones.map((z) => z.id)).toEqual(['near', 'far']);
  expect(map.view.noDelivery.map((a) => a.id)).toEqual(['creek', 'hill']);
  expect(map.view.noDelivery[0]).toEqual({
    id: 'creek',
    name: 'Creek pocket',
    ring: [
      [-121.82, 36.88],
      [-121.79, 36.88],
      [-121.79, 36.9],
      [-121.82, 36.88],
    ],
  });
  // Their own colour, and never the zones' colour.
  const colors = map.create.mock.calls[0]?.[0].colors;
  expect(colors?.noDelivery).toBeTruthy();
  expect(colors?.noDelivery).not.toBe(colors?.zone);
  // Colour is not the only signal: the key says what each drawing is, by name.
  const items = within(legend() ?? document.body).getAllByRole('listitem');
  expect(items.map((item) => item.textContent)).toEqual([
    'Delivery area',
    'No delivery: Creek pocket, Hill road',
  ]);
  expect(screen.queryByText(/Old closure/)).toBeNull();
});

it('redraws when a no-delivery shape is switched off, and drops the key with the last one', async () => {
  const { map, rerender, props } = mount({ noDeliveryAreas });
  await loaded(map);
  rerender(
    <MapPanel
      {...props}
      noDeliveryAreas={noDeliveryAreas.map((area) =>
        area.id === 'hill' ? { ...area, active: false } : area,
      )}
    />,
  );
  expect(map.view.noDelivery.map((a) => a.id)).toEqual(['creek']);
  expect(legend()?.textContent).toContain('No delivery: Creek pocket');
  expect(legend()?.textContent).not.toContain('Hill road');
  rerender(
    <MapPanel
      {...props}
      noDeliveryAreas={noDeliveryAreas.map((area) => ({ ...area, active: false }))}
    />,
  );
  expect(map.view.noDelivery).toEqual([]);
  expect(legend()).toBeNull();
});

it('draws a menu without no-delivery shapes exactly as before: no shapes and no key', async () => {
  const { map, container } = mount();
  await loaded(map);
  expect(map.view.noDelivery).toEqual([]);
  expect(map.view.zones.map((z) => z.id)).toEqual(['near', 'far']);
  expect(legend()).toBeNull();
  expect(container.querySelector('.pos-map')?.className).toBe('pos-map');
  // The view is still the shop, the zones and the pins: 1 + 65 + 4 + 2 points.
  expect(map.view.fits[map.view.fits.length - 1]).toHaveLength(72);
});

it('does not move the view for a no-delivery shape: it sits inside what is already shown', async () => {
  const { map } = mount({ noDeliveryAreas });
  await loaded(map);
  expect(map.view.fits[map.view.fits.length - 1]).toHaveLength(72);
});

it('keeps the map-off fallback unchanged when the menu has no-delivery shapes', () => {
  const { map, container } = mount({ token: null, noDeliveryAreas });
  expect(screen.getByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(map.loader).not.toHaveBeenCalled();
  expect(legend()).toBeNull();
  expect(screen.queryByText(/No delivery/)).toBeNull();
  expect(container.querySelector('.pos-map')?.className).toBe('pos-map');
  expect(list().getAllByRole('button')).toHaveLength(2);
});

it('takes the key away with the map when it fails after drawing', async () => {
  const { map } = mount({ noDeliveryAreas });
  await loaded(map);
  expect(legend()).toBeTruthy();
  await act(() => {
    map.view.emit('error');
    return Promise.resolve();
  });
  expect(screen.getByText(MAP_OFF_TEXT)).toBeTruthy();
  expect(legend()).toBeNull();
});
