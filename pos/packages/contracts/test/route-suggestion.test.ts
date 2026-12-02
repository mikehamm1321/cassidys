import { expect, it } from 'vitest';
import { RouteSuggestionSchema, RouteSuggestionSettingsSchema } from '../src';
const id = '11111111-1111-4111-8111-111111111111';
it('defaults to on, 3 stops, 2 km and 6 minutes, with no shop position', () => {
  expect(RouteSuggestionSettingsSchema.parse({})).toEqual({
    enabled: true,
    maxStops: 3,
    maxSpreadMeters: 2000,
    maxWaitMinutes: 6,
  });
});
it('never allows a run larger than a departure can hold', () => {
  for (const maxStops of [0, 4, 1.5])
    expect(RouteSuggestionSettingsSchema.safeParse({ maxStops }).success).toBe(false);
  const suggestion = {
    kind: 'RUN',
    stops: [1, 2, 3].map((n) => ({ orderId: id, revision: 1, displayNumber: n })),
    spreadMeters: 800,
    waitMinutes: 0,
    reason: 'same direction, 0.5 miles apart',
  };
  expect(RouteSuggestionSchema.safeParse(suggestion).success).toBe(true);
  expect(
    RouteSuggestionSchema.safeParse({
      ...suggestion,
      stops: [...suggestion.stops, suggestion.stops[0]],
    }).success,
  ).toBe(false);
});
