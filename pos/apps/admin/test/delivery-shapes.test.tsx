import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MenuDocumentSchema, type MapConfigResponse, type MenuDocument } from '@cassidys/contracts';
import { matchDeliveryZones } from '@cassidys/domain';
import { DeliveryAreaSection } from '../src/components/sections/DeliveryAreaSection';
import { DeliveryShapesEditor } from '../src/components/sections/DeliveryShapesEditor';
import { MAP_OFF_TEXT, MAP_TIMEOUT_MS } from '../src/maps/AreaMap';
import { NO_ISSUES } from '../src/model/issues';
import { FAKE_TOKEN, fakeAreaMap } from './area-map-fake';
import { smallMenu } from './fixtures/menu';

// Q-69, ADR-0017: the delivery area drawn in the back office. Synthetic positions around a
// made-up shop; the map is a fake that records what it is handed (no WebGL in jsdom).
type Zone = MenuDocument['delivery']['zones'][number];
const SHOP = { latitude: 36.9, longitude: -121.7 };
const MAPPED: MapConfigResponse = {
  map: { provider: 'mapbox', publicToken: FAKE_TOKEN },
  shop: SHOP,
};
const NO_MAP: MapConfigResponse = { map: null, shop: null };
const circleZone: Zone = {
  id: 'delivery_radius',
  name: 'Within 2 miles of the shop',
  feeCents: 300,
  minimumSubtotalCents: 1500,
  shape: { kind: 'RADIUS_MILES', miles: 2, center: SHOP },
  active: true,
};
const boxZone = (id: string, west: number, south: number, east: number, north: number): Zone => ({
  id,
  name: id,
  feeCents: 300,
  minimumSubtotalCents: 1500,
  shape: {
    kind: 'POLYGON',
    points: [
      [west, south],
      [east, south],
      [east, north],
      [west, north],
    ],
  },
  active: true,
});
const menuWith = (delivery: Partial<MenuDocument['delivery']>): MenuDocument => {
  const menu = smallMenu();
  return { ...menu, delivery: { ...menu.delivery, ...delivery } };
};
const at = (longitude: number, latitude: number) => ({ coordinates: { longitude, latitude } });

let latest: MenuDocument | undefined;
function Harness(props: {
  initial: MenuDocument;
  config?: MapConfigResponse;
  map?: ReturnType<typeof fakeAreaMap>;
  whole?: boolean;
}) {
  const [doc, setDoc] = useState(props.initial);
  latest = doc;
  const shared = {
    doc,
    onChange: setDoc,
    mapConfig: props.config ?? MAPPED,
    mapLoader: props.map?.loader,
  };
  return props.whole ? (
    <DeliveryAreaSection {...shared} issues={NO_ISSUES} />
  ) : (
    <DeliveryShapesEditor {...shared} />
  );
}
/** Render with a fake map that has finished loading. */
async function withMap(initial: MenuDocument, whole = false) {
  const map = fakeAreaMap();
  render(<Harness initial={initial} map={map} whole={whole} />);
  await waitFor(() => {
    expect(map.views).toHaveLength(1);
  });
  act(() => {
    map.view.emit('load');
  });
  return map;
}
const delivery = () => MenuDocumentSchema.parse(latest).delivery;
const press = (name: string | RegExp, scope: Pick<typeof screen, 'getByRole'> = screen) => {
  fireEvent.click(scope.getByRole('button', { name }));
};
const shape = (name: string) => within(screen.getByRole('region', { name }));
const tap = (map: ReturnType<typeof fakeAreaMap>, lon: number, lat: number) => {
  act(() => {
    map.view.tap([lon, lat]);
  });
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('drawing the delivery area on the map (Q-69, ADR-0017)', () => {
  it('shows the circle in use as a dashed starting outline and changes nothing by itself', async () => {
    const initial = menuWith({ zones: [circleZone] });
    const map = await withMap(initial);
    expect(latest).toBe(initial);
    expect(map.view.options.token).toBe(FAKE_TOKEN);
    const outline = map.view.shapes.find((s) => s.kind === 'OUTLINE');
    expect(outline?.line).toHaveLength(65);
    // The map opens on the shop and the area, once.
    expect(map.view.fits).toHaveLength(1);
    expect(map.view.fits[0]?.[0]).toEqual([SHOP.longitude, SHOP.latitude]);
    expect(map.view.marker('Shop').position).toEqual([SHOP.longitude, SHOP.latitude]);
    expect(document.body.innerHTML).not.toContain(FAKE_TOKEN);
  });

  it('turns the circle into a shape with the same fee, and switches the circle off', async () => {
    const map = await withMap(menuWith({ zones: [circleZone] }));
    press('Turn the circle into a shape');
    const next = delivery();
    expect(next.overlap).toBe('FIRST_LISTED');
    expect(next.zones.map((z) => [z.id, z.active])).toEqual([
      ['delivery_radius', false],
      ['delivery_area', true],
    ]);
    const drawn = next.zones[1];
    expect(drawn).toMatchObject({
      name: 'Delivery area',
      feeCents: 300,
      minimumSubtotalCents: 1500,
    });
    expect(drawn?.shape?.kind === 'POLYGON' && drawn.shape.points.length).toBe(32);
    // The hub's own matcher reads it: the shop is inside, three miles north is not.
    expect(matchDeliveryZones(next, { coordinates: SHOP })).toEqual({
      status: 'MATCH',
      zoneId: 'delivery_area',
    });
    expect(matchDeliveryZones(next, at(SHOP.longitude, SHOP.latitude + 3 / 69)).status).toBe(
      'OUTSIDE',
    );
    // It is open for changes: a handle on every corner and a "+" on every side.
    expect(map.view.shapes.find((s) => s.key === 'zone:delivery_area')).toMatchObject({
      selected: true,
      kind: 'DELIVERY',
    });
    expect(
      map.view.markers.filter((m) => m.element.className.includes('area-corner')),
    ).toHaveLength(32);
    expect(map.view.markers.filter((m) => m.element.className === 'area-middle')).toHaveLength(32);
    expect(map.view.shapes.some((s) => s.kind === 'OUTLINE')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Turn the circle into a shape' })).toBeNull();
    expect(screen.getByTestId('area-message').textContent).toContain('press Save draft');
  });

  it('draws a shape by tapping its corners; the draft gets it with the third corner', async () => {
    const initial = menuWith({ zones: [{ ...circleZone, active: false }] });
    const map = await withMap(initial);
    // A tap before any shape is being drawn does nothing.
    tap(map, -121.7, 36.9);
    expect(latest).toBe(initial);
    press('+ Add a delivery shape');
    tap(map, -121.7100004, 36.9);
    tap(map, -121.69, 36.9);
    expect(latest).toBe(initial);
    expect(shape('Delivery area').getByText(/Not saved yet: 2 of at least 3 corners/)).toBeTruthy();
    tap(map, -121.69, 36.91);
    const next = delivery();
    expect(next.overlap).toBe('FIRST_LISTED');
    expect(next.zones[1]).toEqual({
      id: 'delivery_area',
      name: 'Delivery area',
      // What the shop charges today, until the owner changes it.
      feeCents: 300,
      minimumSubtotalCents: 1500,
      shape: {
        kind: 'POLYGON',
        points: [
          [-121.71, 36.9],
          [-121.69, 36.9],
          [-121.69, 36.91],
        ],
      },
      active: true,
    });
    expect(matchDeliveryZones(next, at(-121.692, 36.902)).status).toBe('MATCH');
    expect(matchDeliveryZones(next, at(-121.708, 36.908)).status).toBe('OUTSIDE');
    // Tapping stops when the owner says so.
    press('Add corners by tapping the map');
    tap(map, -121.71, 36.91);
    expect(delivery().zones[1]?.shape).toEqual(next.zones[1]?.shape);
  });

  it('refuses a tap that would make the lines cross, and says why', async () => {
    const map = await withMap(
      menuWith({ zones: [boxZone('area', -121.71, 36.9, -121.69, 36.92)] }),
    );
    press('Change', shape('area'));
    press('Add corners by tapping the map');
    const before = latest;
    // After the north-west corner, a corner far to the south-east crosses the south side.
    tap(map, -121.68, 36.89);
    expect(latest).toBe(before);
    expect(screen.getByRole('alert').textContent).toContain('cross');
  });

  it('moves a corner by dragging, and puts it back when the shape would cross itself', async () => {
    const map = await withMap(
      menuWith({ zones: [boxZone('area', -121.71, 36.9, -121.69, 36.92)] }),
    );
    press('Change', shape('area'));
    act(() => {
      map.view.drag('Corner 3 of area', [-121.6800001, 36.93]);
    });
    const points = () => {
      const s = delivery().zones[0]?.shape;
      return s?.kind === 'POLYGON' ? s.points : [];
    };
    expect(points()[2]).toEqual([-121.68, 36.93]);
    expect(map.view.marker('Corner 3 of area').position).toEqual([-121.68, 36.93]);
    const before = latest;
    // Corner 1 (south-west) dragged past the east side: the lines would cross.
    act(() => {
      map.view.drag('Corner 1 of area', [-121.6, 36.925]);
    });
    expect(latest).toBe(before);
    expect(screen.getByRole('alert').textContent).toContain('cross');
    expect(map.view.marker('Corner 1 of area').position).toEqual([-121.71, 36.9]);
  });

  it('adds a corner in the middle of a side and deletes a corner, never below three', async () => {
    const map = await withMap(
      menuWith({ zones: [boxZone('area', -121.71, 36.9, -121.69, 36.92)] }),
    );
    press('Change', shape('area'));
    fireEvent.click(map.view.marker('Add a corner between corner 2 and corner 3').element);
    const points = () => {
      const s = delivery().zones[0]?.shape;
      return s?.kind === 'POLYGON' ? s.points : [];
    };
    expect(points()).toEqual([
      [-121.71, 36.9],
      [-121.69, 36.9],
      [-121.69, 36.91],
      [-121.69, 36.92],
      [-121.71, 36.92],
    ]);
    // The new corner is the selected one, on the map and in the list.
    expect(map.view.marker('Corner 3 of area').element.getAttribute('aria-pressed')).toBe('true');
    press('Delete corner 3');
    press('Delete corner 1');
    expect(points()).toHaveLength(3);
    const before = latest;
    press('Delete corner 1');
    expect(latest).toBe(before);
    expect(screen.getByRole('alert').textContent).toContain('at least 3 corners');
  });

  it('cuts a "we do not deliver here" shape out of the area', async () => {
    const map = await withMap(
      menuWith({ zones: [boxZone('area', -121.71, 36.9, -121.69, 36.92)] }),
    );
    press('+ Add a “we do not deliver here” shape');
    tap(map, -121.705, 36.905);
    tap(map, -121.7, 36.905);
    tap(map, -121.7, 36.91);
    const next = delivery();
    expect(next.noDeliveryAreas).toEqual([
      {
        id: 'no_delivery',
        name: 'No delivery',
        points: [
          [-121.705, 36.905],
          [-121.7, 36.905],
          [-121.7, 36.91],
        ],
        active: true,
      },
    ]);
    expect(next.zones).toHaveLength(1);
    expect(matchDeliveryZones(next, at(-121.701, 36.906))).toEqual({ status: 'OUTSIDE' });
    expect(matchDeliveryZones(next, at(-121.695, 36.915))).toEqual({
      status: 'MATCH',
      zoneId: 'area',
    });
    expect(map.view.shapes.find((s) => s.key === 'cut:no_delivery')?.kind).toBe('NO_DELIVERY');
    // A cut-out has no fee to enter.
    expect(shape('No delivery').queryByLabelText('Delivery fee')).toBeNull();
  });

  it('turns a delivery shape into a no-delivery shape and back', async () => {
    await withMap(
      menuWith({
        zones: [
          boxZone('area', -121.71, 36.9, -121.69, 36.92),
          boxZone('pocket', -121.705, 36.905, -121.7, 36.91),
        ],
      }),
    );
    press('Change', shape('pocket'));
    fireEvent.click(shape('pocket').getByRole('switch', { name: 'We do not deliver here' }));
    let next = delivery();
    expect(next.zones.map((z) => z.id)).toEqual(['area']);
    expect(next.noDeliveryAreas?.map((a) => a.id)).toEqual(['pocket']);
    expect(matchDeliveryZones(next, at(-121.702, 36.907))).toEqual({ status: 'OUTSIDE' });
    // Still open after the change, and it can go back.
    fireEvent.click(shape('pocket').getByRole('switch', { name: 'We do not deliver here' }));
    next = delivery();
    expect(next.zones.map((z) => z.id)).toEqual(['area', 'pocket']);
    expect(next.noDeliveryAreas).toBeUndefined();
  });

  it('names a shape, sets its fee and minimum, and switches it off', async () => {
    await withMap(menuWith({ zones: [boxZone('area', -121.71, 36.9, -121.69, 36.92)] }));
    press('Change', shape('area'));
    const card = () => within(screen.getByRole('region', { name: /area|North side/ }));
    fireEvent.change(card().getByLabelText('Name'), { target: { value: 'North side' } });
    fireEvent.change(card().getByLabelText('Delivery fee'), { target: { value: '4.50' } });
    fireEvent.change(card().getByLabelText('Order minimum for delivery'), {
      target: { value: '20.00' },
    });
    fireEvent.click(card().getByRole('switch', { name: 'In use' }));
    expect(delivery().zones[0]).toMatchObject({
      id: 'area',
      name: 'North side',
      feeCents: 450,
      minimumSubtotalCents: 2000,
      active: false,
    });
  });

  it('lets the owner say which shape wins where two overlap: the one higher in the list', async () => {
    const inner = boxZone('inner', -121.705, 36.905, -121.695, 36.915);
    const outer = { ...boxZone('outer', -121.72, 36.89, -121.68, 36.93), feeCents: 500 };
    await withMap(menuWith({ zones: [outer, inner] }));
    press('Change', shape('inner'));
    press('Move up');
    const next = delivery();
    expect(next.zones.map((z) => z.id)).toEqual(['inner', 'outer']);
    expect(next.overlap).toBe('FIRST_LISTED');
    expect(matchDeliveryZones(next, at(-121.7, 36.91))).toEqual({
      status: 'MATCH',
      zoneId: 'inner',
    });
    expect(matchDeliveryZones(next, at(-121.715, 36.895))).toEqual({
      status: 'MATCH',
      zoneId: 'outer',
    });
    expect(shape('inner').getByRole('button', { name: 'Move up' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('deletes a shape only after asking', async () => {
    const initial = menuWith({
      zones: [boxZone('area', -121.71, 36.9, -121.69, 36.92)],
      noDeliveryAreas: [
        {
          id: 'pocket',
          name: 'Pocket',
          points: [
            [-121.705, 36.905],
            [-121.7, 36.905],
            [-121.7, 36.91],
          ],
          active: true,
        },
      ],
    });
    await withMap(initial);
    press('Change', shape('Pocket'));
    press('Delete shape');
    expect(latest).toBe(initial);
    press('Keep it');
    expect(latest).toBe(initial);
    press('Delete shape');
    press('Yes, delete the shape');
    expect(delivery().noDeliveryAreas).toBeUndefined();
    expect(delivery().zones).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'Pocket' })).toBeNull();
  });

  it('leaves every other zone and field of the menu as it was', async () => {
    const zip: Zone = {
      id: 'town',
      name: 'Town',
      feeCents: 300,
      minimumSubtotalCents: 0,
      shape: { kind: 'ZIP_CODES', zips: ['95000'], country: 'US' },
      active: true,
    };
    const initial = menuWith({ zones: [zip, boxZone('area', -121.71, 36.9, -121.69, 36.92)] });
    const map = await withMap(initial);
    press('Change', shape('area'));
    act(() => {
      map.view.drag('Corner 1 of area', [-121.72, 36.9]);
    });
    expect(latest).toEqual({
      ...initial,
      delivery: {
        ...initial.delivery,
        // A ZIP zone is in use too, so no overlap rule is set: its place cannot be chosen here.
        zones: [
          zip,
          {
            ...boxZone('area', -121.71, 36.9, -121.69, 36.92),
            shape: {
              kind: 'POLYGON',
              points: [
                [-121.72, 36.9],
                [-121.69, 36.9],
                [-121.69, 36.92],
                [-121.71, 36.92],
              ],
            },
          },
        ],
      },
    });
  });
});

describe('the delivery area with no map (list of corners)', () => {
  it('with no map token, shows one line and the shapes as editable corner lists', () => {
    const initial = menuWith({ zones: [boxZone('area', -121.71, 36.9, -121.69, 36.92)] });
    render(<Harness initial={initial} config={NO_MAP} />);
    expect(screen.getByRole('note').textContent).toBe(MAP_OFF_TEXT);
    press('Change', shape('area'));
    expect(screen.queryByRole('button', { name: 'Add corners by tapping the map' })).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>('Corner 2 latitude').value).toBe('36.9');
    expect(screen.getByLabelText<HTMLInputElement>('Corner 2 longitude').value).toBe('-121.69');
    // Move a corner by typing; it is kept when the field is left.
    const field = screen.getByLabelText('Corner 3 latitude');
    fireEvent.change(field, { target: { value: '36.93' } });
    expect(latest).toBe(initial);
    fireEvent.blur(field);
    const s = delivery().zones[0]?.shape;
    expect(s?.kind === 'POLYGON' && s.points[2]).toEqual([-121.69, 36.93]);
    // A number that is not a latitude is named and not saved.
    const before = latest;
    fireEvent.change(screen.getByLabelText('Corner 1 latitude'), { target: { value: '95' } });
    fireEvent.blur(screen.getByLabelText('Corner 1 latitude'));
    expect(latest).toBe(before);
    expect(screen.getByRole('alert').textContent).toContain('between -90 and 90');
  });

  it('builds a whole shape from typed corners', () => {
    const initial = menuWith({ zones: [circleZone] });
    render(<Harness initial={initial} config={NO_MAP} />);
    press('+ Add a delivery shape');
    const typeCorner = (lat: string, lon: string) => {
      fireEvent.change(screen.getByLabelText('New corner latitude'), { target: { value: lat } });
      fireEvent.change(screen.getByLabelText('New corner longitude'), { target: { value: lon } });
      press(/^Add corner/);
    };
    typeCorner('36.9', 'west');
    expect(screen.getByRole('alert').textContent).toContain('two numbers');
    typeCorner('36.9', '-121.71');
    typeCorner('36.9', '-121.69');
    expect(latest).toBe(initial);
    typeCorner('36.92', '-121.69');
    const drawn = delivery().zones[1];
    expect(drawn?.shape).toEqual({
      kind: 'POLYGON',
      points: [
        [-121.71, 36.9],
        [-121.69, 36.9],
        [-121.69, 36.92],
      ],
    });
    // The circle is still on: the section says what that means, and no fee is picked
    // between the circle and the shape (nobody ordered them).
    expect(screen.getByText(/It is still on/).textContent).toContain('refused');
    expect(delivery().overlap).toBeUndefined();
    expect(matchDeliveryZones(delivery(), at(-121.692, 36.902))).toEqual({
      status: 'AMBIGUOUS',
      zoneIds: ['delivery_area', 'delivery_radius'],
    });
    expect(screen.queryByRole('button', { name: 'Turn the circle into a shape' })).toBeNull();
  });

  it.each([
    ['the map library does not load', { loadFails: true }],
    ['this device cannot draw maps', { createThrows: true }],
  ])('falls back to the lists when %s', async (_name, options) => {
    const map = fakeAreaMap(options);
    render(
      <Harness
        initial={menuWith({ zones: [boxZone('area', -121.71, 36.9, -121.69, 36.92)] })}
        map={map}
      />,
    );
    expect((await screen.findByRole('note')).textContent).toBe(MAP_OFF_TEXT);
    expect(screen.getByRole('region', { name: 'area' })).toBeTruthy();
  });

  it('falls back when the map reports an error, and stops offering map actions', async () => {
    const map = await withMap(
      menuWith({ zones: [boxZone('area', -121.71, 36.9, -121.69, 36.92)] }),
    );
    press('Change', shape('area'));
    expect(screen.getByRole('button', { name: 'Add corners by tapping the map' })).toBeTruthy();
    act(() => {
      map.view.emit('error');
    });
    expect(screen.getByRole('note').textContent).toBe(MAP_OFF_TEXT);
    expect(map.view.removed).toBe(true);
    expect(screen.queryByRole('button', { name: 'Add corners by tapping the map' })).toBeNull();
    expect(screen.getByLabelText('Corner 1 latitude')).toBeTruthy();
  });

  it('falls back when nothing is drawn after 8 seconds, and when the browser is offline', async () => {
    vi.useFakeTimers();
    const map = fakeAreaMap();
    render(<Harness initial={menuWith({ zones: [circleZone] })} map={map} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MAP_TIMEOUT_MS - 1);
    });
    expect(screen.queryByRole('note')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByRole('note').textContent).toBe(MAP_OFF_TEXT);
    vi.useRealTimers();

    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const offline = fakeAreaMap();
    render(<Harness initial={menuWith({ zones: [circleZone] })} map={offline} />);
    expect(screen.getAllByRole('note')).toHaveLength(2);
    expect(offline.loader).not.toHaveBeenCalled();
  });
});

describe('the Delivery section with the hub', () => {
  it('asks the hub for the map settings and falls back to the lists when the hub cannot say', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        calls.push(url);
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }),
    );
    const map = fakeAreaMap();
    render(
      <DeliveryAreaSection
        doc={menuWith({ zones: [circleZone] })}
        onChange={() => undefined}
        issues={NO_ISSUES}
        mapLoader={map.loader}
      />,
    );
    expect((await screen.findByRole('note')).textContent).toBe(MAP_OFF_TEXT);
    expect(calls).toEqual(['/v1/map-config']);
    expect(map.loader).not.toHaveBeenCalled();
    // The circle form is still there.
    expect(screen.getByLabelText('Radius in miles')).toBeTruthy();
  });

  it('draws the map with the token the hub sends', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(MAPPED), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      ),
    );
    const map = fakeAreaMap();
    render(
      <DeliveryAreaSection
        doc={menuWith({ zones: [circleZone] })}
        onChange={() => undefined}
        issues={NO_ISSUES}
        mapLoader={map.loader}
      />,
    );
    await waitFor(() => {
      expect(map.views).toHaveLength(1);
    });
    expect(map.view.options.token).toBe(FAKE_TOKEN);
  });

  it('using the simple circle switches drawn delivery shapes off and keeps them and the cut-outs', async () => {
    const pocket = {
      id: 'pocket',
      name: 'Pocket',
      points: [
        [-121.705, 36.905],
        [-121.7, 36.905],
        [-121.7, 36.91],
      ] as [number, number][],
      active: true,
    };
    await withMap(
      menuWith({
        zones: [boxZone('area', -121.71, 36.9, -121.69, 36.92), { ...circleZone, active: false }],
        noDeliveryAreas: [pocket],
        overlap: 'FIRST_LISTED',
      }),
      true,
    );
    press('Use this delivery radius');
    const next = delivery();
    expect(next.zones.map((z) => [z.id, z.active])).toEqual([
      ['area', false],
      ['delivery_radius', true],
    ]);
    expect(next.noDeliveryAreas).toEqual([pocket]);
    expect(next.overlap).toBeUndefined();
    // The drawn shape is not listed as raw stored data: it has its own card.
    expect(screen.queryByText('Other delivery zones')).toBeNull();
    expect(screen.getByRole('region', { name: 'area' })).toBeTruthy();
    // Turning the circle off and a shape back on makes the list order the rule again.
    press('Turn the radius off');
    press('Change', shape('area'));
    fireEvent.click(shape('area').getByRole('switch', { name: 'In use' }));
    expect(delivery().overlap).toBe('FIRST_LISTED');
    press('Delete shape');
    press('Yes, delete the shape');
    expect(delivery().overlap).toBeUndefined();
  });
});

describe('the menu check for no-delivery shapes', () => {
  it('refuses two no-delivery shapes with one id, so each card edits its own shape', () => {
    const pocket = {
      id: 'pocket',
      name: 'Pocket',
      points: [
        [-121.705, 36.905],
        [-121.7, 36.905],
        [-121.7, 36.91],
      ] as [number, number][],
      active: true,
    };
    expect(MenuDocumentSchema.safeParse(menuWith({ noDeliveryAreas: [pocket] })).success).toBe(
      true,
    );
    const twice = MenuDocumentSchema.safeParse(menuWith({ noDeliveryAreas: [pocket, pocket] }));
    expect(twice.success).toBe(false);
    expect(JSON.stringify(twice.error?.issues)).toContain('duplicate delivery.noDeliveryAreas id');
  });
});
