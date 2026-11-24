import { describe, expect, it, vi } from 'vitest';
import { placeholderMenu } from '@cassidys/testing';
import {
  addressLookupFor,
  checkAddressLookups,
  DELIVERY_LOOKUP_CHECK_ID,
  deliveryAreaNeedsPositions,
  deliveryLookupWarning,
  sharedTokenWarning,
  type AddressLookupConfig,
} from '../src/customers/address-lookup';

/**
 * N-9 (review A2, B5): the hub says at start-up when every delivery would be refused (the
 * area needs stored positions and no stored lookup was built), and when the paid lookup key
 * is the key screens get for the map. Synthetic tokens; nothing here calls Mapbox (building a
 * provider sends nothing).
 */
const PK = 'pk.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN.abcdefghijklmnopqrstuv'; // synthetic test token; secret-scan: allow
const SK = 'sk.ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponm.ZYXWVUTSRQPONMLKJIHGFE'; // synthetic test token; secret-scan: allow
const PK2 = 'pk.QRSTUVWXYZabcdefghijklmnopqrstuvwxyzABCD.QRSTUVWXYZabcdefghijkl'; // synthetic test token; secret-scan: allow

type Delivery = ReturnType<typeof placeholderMenu>['delivery'];
const zipOnly = (): Delivery => ({
  feeTaxable: false,
  zones: [
    {
      id: 'zip',
      name: 'ZIP',
      feeCents: 300,
      minimumSubtotalCents: 0,
      active: true,
      shape: { kind: 'ZIP_CODES', zips: ['95076'], country: 'US' },
    },
  ],
});
const areas: Record<string, () => Delivery> = {
  circle: () => ({
    feeTaxable: false,
    zones: [
      {
        id: 'circle',
        name: 'Circle',
        feeCents: 300,
        minimumSubtotalCents: 0,
        active: true,
        shape: { kind: 'RADIUS_MILES', miles: 3, center: { latitude: 36.9, longitude: -121.7 } },
      },
    ],
  }),
  shape: () => ({
    feeTaxable: false,
    zones: [
      {
        id: 'shape',
        name: 'Shape',
        feeCents: 300,
        minimumSubtotalCents: 0,
        active: true,
        shape: {
          kind: 'POLYGON',
          points: [
            [0, 0],
            [1, 0],
            [1, 1],
          ],
        },
      },
    ],
  }),
  'cut-out beside a ZIP zone': () => ({
    ...zipOnly(),
    noDeliveryAreas: [
      {
        id: 'pocket',
        name: 'Pocket',
        active: true,
        points: [
          [0, 0],
          [1, 0],
          [1, 1],
        ],
      },
    ],
  }),
};

describe('which delivery areas need a stored position', () => {
  it.each(Object.keys(areas))('%s: yes', (name) => {
    expect(deliveryAreaNeedsPositions(areas[name]?.() ?? zipOnly())).toBe(true);
  });
  it('a ZIP-only area, a switched-off circle and a switched-off cut-out: no', () => {
    const off = areas['circle']?.() ?? zipOnly();
    for (const zone of off.zones) zone.active = false;
    const pocket = areas['cut-out beside a ZIP zone']?.() ?? zipOnly();
    for (const area of pocket.noDeliveryAreas ?? []) area.active = false;
    expect(deliveryAreaNeedsPositions(zipOnly())).toBe(false);
    expect(deliveryAreaNeedsPositions(off)).toBe(false);
    expect(deliveryAreaNeedsPositions(pocket)).toBe(false);
  });
  it('the shipped placeholder menu (two circles) needs them', () => {
    expect(deliveryAreaNeedsPositions(placeholderMenu().delivery)).toBe(true);
  });
});

describe('the delivery warning, over the settings matrix', () => {
  const config = (
    token: boolean,
    stored: boolean,
  ): AddressLookupConfig & { MAPBOX_STORED_LOOKUPS: 'on' | 'off' } => ({
    // Development builds the real adapter object (no request is sent by building it).
    NODE_ENV: 'development',
    MAPBOX_TOKEN: token ? SK : undefined,
    MAPBOX_PUBLIC_TOKEN: undefined,
    MAPBOX_STORED_LOOKUPS: stored ? 'on' : 'off',
    MAPBOX_API_URL: undefined,
  });
  const cases: [needs: boolean, stored: boolean, token: boolean, warns: RegExp | undefined][] = [
    [true, true, true, undefined],
    [true, false, true, /stored address lookups are off/],
    // "on" without a key is refused by the settings check; if it got here it still warns.
    [true, true, false, /no Mapbox key \(MAPBOX_TOKEN\)/],
    [true, false, false, /no Mapbox key \(MAPBOX_TOKEN\)/],
    [false, true, true, undefined],
    [false, false, true, undefined],
    [false, true, false, undefined],
    [false, false, false, undefined],
  ];
  it.each(cases)(
    'area needs positions %s, stored lookups on %s, token %s',
    (needs, stored, token, warns) => {
      const settings = config(token, stored);
      const message = deliveryLookupWarning({
        needsPositions: needs,
        geocoder: addressLookupFor(settings).geocoder,
        config: settings,
      });
      if (warns === undefined) expect(message).toBeUndefined();
      else {
        expect(message).toMatch(/^Delivery orders will be refused/);
        expect(message).toMatch(warns);
        expect(message).not.toContain(SK);
      }
    },
  );
  it('warns when the settings are right but no lookup could be built (a test hub)', () => {
    const settings = { ...config(true, true), NODE_ENV: 'test' as const };
    expect(addressLookupFor(settings).geocoder).toBeUndefined();
    expect(
      deliveryLookupWarning({ needsPositions: true, geocoder: undefined, config: settings }),
    ).toMatch(/not available on this hub/);
  });
});

describe('the shared key warning (review B5)', () => {
  const settings = (token: string, publicToken: string | undefined, stored: 'on' | 'off') => {
    const value: AddressLookupConfig = {
      NODE_ENV: 'development',
      MAPBOX_TOKEN: token,
      MAPBOX_PUBLIC_TOKEN: publicToken,
      MAPBOX_STORED_LOOKUPS: stored,
      MAPBOX_API_URL: undefined,
    };
    return sharedTokenWarning(value, addressLookupFor(value).mapToken);
  };
  it('warns when the stored-lookup key is the map key, by itself or set twice', () => {
    for (const warning of [settings(PK, undefined, 'on'), settings(PK, PK, 'on')]) {
      expect(warning).toMatch(/also the key sent to screens for the map/);
      expect(warning).not.toContain(PK);
    }
  });
  it('is quiet with two keys, a secret key alone, or no stored lookups', () => {
    expect(settings(SK, PK, 'on')).toBeUndefined();
    expect(settings(PK, PK2, 'on')).toBeUndefined();
    expect(settings(SK, undefined, 'on')).toBeUndefined();
    expect(settings(PK, undefined, 'off')).toBeUndefined();
  });
});

describe('the start-up check', () => {
  const store = () => ({
    openFromMonitor: vi.fn().mockResolvedValue({ id: 'x', opened: true, reopened: false }),
    resolveFromMonitor: vi.fn().mockResolvedValue(true),
  });
  const now = new Date('2026-11-24T08:00:00Z');
  const off: AddressLookupConfig = {
    NODE_ENV: 'development',
    MAPBOX_TOKEN: PK,
    MAPBOX_PUBLIC_TOKEN: undefined,
    MAPBOX_STORED_LOOKUPS: 'off',
    MAPBOX_API_URL: undefined,
  };
  it('logs one line and opens the Support incident when delivery cannot be priced', async () => {
    const log = { warn: vi.fn() };
    const incidents = store();
    const result = await checkAddressLookups({
      config: off,
      geocoder: undefined,
      mapToken: PK,
      delivery: areas['circle']?.(),
      log,
      incidents: { store: incidents, locationId: 'loc', now },
    });
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(result.delivery);
    expect(incidents.openFromMonitor).toHaveBeenCalledWith(
      'loc',
      DELIVERY_LOOKUP_CHECK_ID,
      'warning',
      result.delivery,
      now,
    );
    expect(incidents.resolveFromMonitor).not.toHaveBeenCalled();
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(PK);
  });
  it('clears the incident and logs nothing when the area needs no positions', async () => {
    const log = { warn: vi.fn() };
    const incidents = store();
    await checkAddressLookups({
      config: off,
      geocoder: undefined,
      mapToken: PK,
      delivery: zipOnly(),
      log,
      incidents: { store: incidents, locationId: 'loc', now },
    });
    expect(log.warn).not.toHaveBeenCalled();
    expect(incidents.openFromMonitor).not.toHaveBeenCalled();
    expect(incidents.resolveFromMonitor).toHaveBeenCalledWith('loc', DELIVERY_LOOKUP_CHECK_ID, now);
  });
  it('logs the shared key warning, and a Support list that fails is one more line', async () => {
    const log = { warn: vi.fn() };
    const on = { ...off, MAPBOX_STORED_LOOKUPS: 'on' as const };
    const lookup = addressLookupFor(on);
    const incidents = store();
    incidents.resolveFromMonitor.mockRejectedValue(new Error(`database down ${PK}`));
    const result = await checkAddressLookups({
      config: on,
      geocoder: lookup.geocoder,
      mapToken: lookup.mapToken,
      delivery: areas['circle']?.(),
      log,
      incidents: { store: incidents, locationId: 'loc', now },
    });
    expect(result.delivery).toBeUndefined();
    expect(result.sharedToken).toBeDefined();
    expect(log.warn.mock.calls).toEqual([
      [result.sharedToken],
      ['The delivery lookup warning could not be written to the Support list'],
    ]);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(PK);
  });
  it('with nothing published there is no delivery warning', async () => {
    const log = { warn: vi.fn() };
    const result = await checkAddressLookups({
      config: off,
      geocoder: undefined,
      mapToken: PK,
      delivery: undefined,
      log,
    });
    expect(result.delivery).toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  });
});
