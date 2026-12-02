import { describe, expect, it } from 'vitest';
import { MapConfigResponseSchema } from '../src';

// Synthetic tokens in Mapbox's shape; neither is a real credential.
const PUBLIC = `pk.${'a'.repeat(40)}.${'b'.repeat(22)}`; // secret-scan: allow
const SECRET = `sk.${'a'.repeat(40)}.${'b'.repeat(22)}`; // secret-scan: allow
const SHOP = { latitude: 36.97, longitude: -122.03 };

describe('map config contract (ADR-0016)', () => {
  it('accepts a public token with the shop position', () => {
    const value = { map: { provider: 'mapbox', publicToken: PUBLIC }, shop: SHOP };
    expect(MapConfigResponseSchema.parse(value)).toEqual(value);
  });

  it('accepts a hub with no map token and no known shop position', () => {
    expect(MapConfigResponseSchema.parse({ map: null, shop: null })).toEqual({
      map: null,
      shop: null,
    });
  });

  it('refuses a secret token: only a public one may reach a terminal', () => {
    expect(
      MapConfigResponseSchema.safeParse({
        map: { provider: 'mapbox', publicToken: SECRET },
        shop: SHOP,
      }).success,
    ).toBe(false);
  });

  it('refuses anything that is not token-shaped and any extra field', () => {
    for (const publicToken of ['', 'pk.', 'pk.short.x', `${PUBLIC} extra`, `x${PUBLIC}`])
      expect(
        MapConfigResponseSchema.safeParse({ map: { provider: 'mapbox', publicToken }, shop: null })
          .success,
      ).toBe(false);
    expect(
      MapConfigResponseSchema.safeParse({ map: null, shop: null, secretToken: SECRET }).success,
    ).toBe(false);
  });
});
