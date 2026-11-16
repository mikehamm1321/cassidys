import { afterEach, describe, expect, it } from 'vitest';
import {
  forgetShopTimeZone,
  formatShopDateTime,
  formatShopTime,
  rememberShopTimeZone,
} from '../src/shell/shopTime';

// 2026-11-14 22:30 UTC: 2:30 PM in Los Angeles, 5:30 PM in New York, 7:30 AM next day in Tokyo.
const AT = '2026-11-14T22:30:00.000Z';

afterEach(forgetShopTimeZone);

describe('shop time', () => {
  it('shows the time in the zone it is given, whatever the terminal zone is', () => {
    expect(formatShopTime(AT, 'America/Los_Angeles')).toBe('2:30 PM');
    expect(formatShopTime(AT, 'America/New_York')).toBe('5:30 PM');
    expect(formatShopTime(AT, 'Asia/Tokyo')).toBe('7:30 AM');
  });

  it('shows the date and time in the shop zone, including a date that differs from UTC', () => {
    expect(formatShopDateTime(AT, 'America/Los_Angeles')).toBe('Nov 14, 2:30 PM');
    expect(formatShopDateTime(AT, 'Asia/Tokyo')).toBe('Nov 15, 7:30 AM');
  });

  it('uses the last zone the hub gave when a screen has none of its own', () => {
    rememberShopTimeZone('America/Los_Angeles');
    expect(formatShopTime(AT)).toBe('2:30 PM');
    expect(formatShopTime(AT, 'America/New_York')).toBe('5:30 PM');
  });

  it('ignores a zone it does not know and an unreadable time', () => {
    rememberShopTimeZone('Not/AZone');
    expect(formatShopTime(AT, 'Not/AZone')).toBe(formatShopTime(AT));
    expect(formatShopTime('nonsense', 'America/Los_Angeles')).toBe('');
    expect(formatShopDateTime('nonsense')).toBe('');
  });
});
