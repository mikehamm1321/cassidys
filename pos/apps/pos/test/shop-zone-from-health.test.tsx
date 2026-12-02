import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { fetchHubStatus, fetchLocation } from '../src/api';
import { useHubStatus } from '../src/shell/useHubStatus';
import {
  forgetShopTimeZone,
  formatShopDateTime,
  formatShopTime,
  rememberShopLocation,
  shopBusinessDayCutoff,
  shopTimeZone,
} from '../src/shell/shopTime';
import { businessToday } from '../src/board/businessDay';
import { FakeHub } from './fake-hub';

/**
 * Backlog 14 (quality review 2026-11-15): the dispatch board, the time clock and the caller
 * list knew the shop's time zone only from the last order they happened to see. The hub's
 * health answer carries the zone and the business-day cutoff; the POS asks it from its first
 * second, so every screen has the shop's zone and day from the first probe.
 */

// 2026-11-14 22:30 UTC: 2:30 PM in Los Angeles, 7:30 AM on the 15th in Tokyo.
const AT = '2026-11-14T22:30:00.000Z';
const health = (location: Record<string, unknown>) =>
  new FakeHub().on('GET', '/v1/health', {
    status: 200,
    body: {
      status: 'ok',
      location: { id: 'loc_hub', name: "Cassidy's Pizza", ...location },
    },
  });

afterEach(() => {
  forgetShopTimeZone();
  vi.unstubAllGlobals();
  delete (globalThis as { fetch?: unknown }).fetch;
});

describe('the shop`s zone and day come from the hub`s health answer', () => {
  it('a screen with no zone of its own uses the zone from the first health check', async () => {
    expect(shopTimeZone()).toBeUndefined();
    health({ timeZone: 'Asia/Tokyo', businessDayCutoff: '04:00' }).install();
    expect((await fetchHubStatus()).hub).toBe('ok');
    expect(shopTimeZone()).toBe('Asia/Tokyo');
    expect(formatShopTime(AT)).toBe('7:30 AM');
    expect(formatShopDateTime(AT)).toBe('Nov 15, 7:30 AM');
  });

  it('the header`s hub light learns the zone on its very first probe', async () => {
    health({ timeZone: 'America/Los_Angeles', businessDayCutoff: '05:00' }).install();
    const { result } = renderHook(() => useHubStatus());
    await waitFor(() => {
      expect(result.current.probes).toBe(1);
    });
    expect(formatShopTime(AT)).toBe('2:30 PM');
    expect(shopBusinessDayCutoff()).toBe('05:00');
  });

  it('the shop`s name read at start-up carries the zone too', async () => {
    health({ timeZone: 'America/New_York', businessDayCutoff: '03:30:00' }).install();
    expect(await fetchLocation()).toMatchObject({ id: 'loc_hub' });
    expect(shopTimeZone()).toBe('America/New_York');
    // The database's "HH:MM:SS" is read as "HH:MM".
    expect(shopBusinessDayCutoff()).toBe('03:30');
  });

  it('an older hub, a degraded hub or an unreadable value changes nothing that was known', async () => {
    expect(shopBusinessDayCutoff()).toBe('04:00');
    rememberShopLocation({ timeZone: 'America/Los_Angeles', businessDayCutoff: '05:00' });
    // An older hub: no zone, no cutoff.
    new FakeHub()
      .on('GET', '/v1/health', {
        status: 200,
        body: { status: 'ok', location: { id: 'loc_hub', name: 'Shop' } },
      })
      .install();
    await fetchHubStatus();
    expect([shopTimeZone(), shopBusinessDayCutoff()]).toEqual(['America/Los_Angeles', '05:00']);
    // A hub whose database is down answers 503.
    new FakeHub()
      .on('GET', '/v1/health', {
        status: 503,
        body: {
          status: 'degraded',
          location: { id: 'loc_hub', name: 'Shop', timeZone: 'Asia/Tokyo' },
        },
      })
      .install();
    expect((await fetchHubStatus()).hub).toBe('degraded');
    expect(shopTimeZone()).toBe('America/Los_Angeles');
    // Nonsense is ignored.
    rememberShopLocation({ timeZone: 'Not/AZone', businessDayCutoff: '25:00' });
    rememberShopLocation({ timeZone: 42, businessDayCutoff: '4 AM' });
    rememberShopLocation(null);
    expect([shopTimeZone(), shopBusinessDayCutoff()]).toEqual(['America/Los_Angeles', '05:00']);
  });
});

describe('the board counts today from the shop`s own cutoff', () => {
  // 12:45 UTC on the 15th is 4:45 AM in Los Angeles.
  const EARLY = new Date('2026-11-15T12:45:00.000Z');

  it('uses 4 AM until the hub has said otherwise', () => {
    expect(businessToday(EARLY, 'America/Los_Angeles')).toBe('2026-11-15');
  });

  it('a 5 AM cutoff from the hub keeps 4:45 AM on the day before', async () => {
    health({ timeZone: 'America/Los_Angeles', businessDayCutoff: '05:00' }).install();
    await fetchHubStatus();
    // No zone given by the screen: the hub's zone and cutoff both apply.
    expect(businessToday(EARLY)).toBe('2026-11-14');
    // At the cutoff itself the new day starts (12:59 UTC is 4:59 AM, 13:00 is 5:00 AM).
    expect(businessToday(new Date('2026-11-15T12:59:00.000Z'))).toBe('2026-11-14');
    expect(businessToday(new Date('2026-11-15T13:00:00.000Z'))).toBe('2026-11-15');
  });

  it('follows wall-clock time across a daylight-saving change', () => {
    // 2026-11-01: Los Angeles falls back at 2 AM. 11:30 UTC is 3:30 AM local (PST), before
    // the 4 AM cutoff: still October 31st's day. 12:00 UTC is 4:00 AM: November 1st.
    expect(businessToday(new Date('2026-11-01T11:30:00.000Z'), 'America/Los_Angeles')).toBe(
      '2026-10-31',
    );
    expect(businessToday(new Date('2026-11-01T12:00:00.000Z'), 'America/Los_Angeles')).toBe(
      '2026-11-01',
    );
  });
});
