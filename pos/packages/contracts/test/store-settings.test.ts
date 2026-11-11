import { describe, expect, it } from 'vitest';
import { RouteSuggestionSettingsInputSchema, RouteSuggestionSettingsSchema } from '../src/index';

const VALID = {
  enabled: true,
  maxStops: 3,
  maxSpreadMeters: 2_000,
  maxWaitMinutes: 6,
  shop: { latitude: 36.97411, longitude: -122.03079 },
};

describe('route suggestion settings as the admin saves them', () => {
  it('accepts a whole setting, with or without the shop position', () => {
    expect(RouteSuggestionSettingsInputSchema.parse(VALID)).toEqual(VALID);
    const { shop: _shop, ...noShop } = VALID;
    expect(RouteSuggestionSettingsInputSchema.parse(noShop)).toEqual(noShop);
  });

  it('never fills a missing number with the default', () => {
    for (const field of ['enabled', 'maxStops', 'maxSpreadMeters', 'maxWaitMinutes'] as const) {
      const partial = Object.fromEntries(Object.entries(VALID).filter(([k]) => k !== field));
      const result = RouteSuggestionSettingsInputSchema.safeParse(partial);
      expect(result.success, field).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual([field]);
    }
  });

  it('keeps the same limits as the setting the dispatch board reads', () => {
    for (const bad of [
      { maxStops: 0 },
      { maxStops: 4 },
      { maxSpreadMeters: 99 },
      { maxSpreadMeters: 20_001 },
      { maxWaitMinutes: 31 },
      { shop: { latitude: 91, longitude: 0 } },
      { shop: { latitude: 0, longitude: 180.1 } },
    ]) {
      const value = { ...VALID, ...bad };
      expect(RouteSuggestionSettingsInputSchema.safeParse(value).success).toBe(false);
      expect(RouteSuggestionSettingsSchema.safeParse(value).success).toBe(false);
    }
  });

  it('refuses a field it does not know', () => {
    expect(RouteSuggestionSettingsInputSchema.safeParse({ ...VALID, drivers: 2 }).success).toBe(
      false,
    );
  });
});
