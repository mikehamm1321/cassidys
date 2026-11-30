// This PC is somewhere else: Tokyo (UTC+9, 17 hours from the shop in November). Set before
// any Date is made, so every Date in this file runs in it.
// (Vitest runs on Node; this app's types are the browser's, so `process` is reached this way.)
(globalThis as unknown as { process: { env: Record<string, string> } }).process.env['TZ'] =
  'Asia/Tokyo';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  addDaysTo,
  businessDayOf,
  formatBusinessDate,
  formatBusinessWeekday,
  formatCutoff,
  formatShopDateTime,
  formatShopDayTime,
  formatShopTime,
  readShopWallTime,
  resetShopTime,
  shopWallTimeOf,
  shopWallTimeToInstant,
  wallTimeNote,
} from '../src/model/shop-time';
import { businessDate } from '../src/api/reports';
import { fromLocalInput, toLocalInput } from '../src/api/time-clock';
import { FakeHub, PRINCIPAL } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { navItem, renderApp } from './render';

const LA = 'America/Los_Angeles';

afterEach(() => {
  resetShopTime();
});

describe('the process really is in another zone', () => {
  it('Tokyo', () => {
    expect(new Date('2026-11-14T10:30:00Z').getHours()).toBe(19);
    expect(new Date('2026-11-14T10:30:00Z').getTimezoneOffset()).toBe(-540);
  });
});

describe('businessDayOf', () => {
  it('counts the day to the cutoff on the shop clock, not this PC', () => {
    // 2:30 AM Saturday in Los Angeles (PST), 7:30 PM Saturday in Tokyo: still Friday.
    expect(businessDayOf('2026-11-14T10:30:00Z', LA, '04:00')).toBe('2026-11-13');
    // 3:59 AM is Friday, 4:00 AM is Saturday.
    expect(businessDayOf('2026-11-14T11:59:00Z', LA, '04:00')).toBe('2026-11-13');
    expect(businessDayOf('2026-11-14T12:00:00Z', LA, '04:00')).toBe('2026-11-14');
    // 11 PM Saturday in Los Angeles is Sunday in UTC and in Tokyo: Saturday.
    expect(businessDayOf('2026-11-15T07:00:00Z', LA, '04:00')).toBe('2026-11-14');
    // Another cutoff and another zone.
    // New York (EST, UTC-5) with a 5 AM cutoff: 4:59 AM is Friday, 5:00 AM is Saturday.
    expect(businessDayOf('2026-11-14T09:59:00Z', 'America/New_York', '05:00')).toBe('2026-11-13');
    expect(businessDayOf('2026-11-14T10:00:00Z', 'America/New_York', '05:00')).toBe('2026-11-14');
  });

  it('is not a 24-hour assumption around the clock changes', () => {
    // Spring forward, Sunday 8 March 2026: 3:59 AM PDT is 10:59Z, 4:00 AM PDT is 11:00Z.
    expect(businessDayOf('2026-03-08T10:59:00Z', LA, '04:00')).toBe('2026-03-07');
    expect(businessDayOf('2026-03-08T11:00:00Z', LA, '04:00')).toBe('2026-03-08');
    // Fall back, Sunday 1 November 2026: 4:00 AM PST is 12:00Z (the 1 AM hour happened twice).
    expect(businessDayOf('2026-11-01T11:59:00Z', LA, '04:00')).toBe('2026-10-31');
    expect(businessDayOf('2026-11-01T12:00:00Z', LA, '04:00')).toBe('2026-11-01');
  });

  it('the reports helper uses the shop zone too', () => {
    expect(businessDate(new Date('2026-11-14T10:30:00Z'))).toBe('2026-11-13');
    expect(addDaysTo('2026-03-01', -1)).toBe('2026-02-28');
  });
});

describe('formatting on the shop clock', () => {
  it('shows the shop time, whatever this PC says', () => {
    expect(formatShopTime('2026-11-14T02:05:00Z', LA)).toBe('6:05 PM');
    expect(formatShopDateTime('2026-11-14T02:05:00Z', LA)).toBe('Nov 13, 2026, 6:05 PM');
    expect(formatShopDayTime('2026-11-14T02:05:00Z', LA)).toBe('Fri 6:05 PM');
    expect(formatCutoff('04:00')).toBe('4 AM');
    expect(formatCutoff('04:30')).toBe('4:30 AM');
    expect(formatCutoff('12:00')).toBe('12 PM');
    expect(formatCutoff('00:00')).toBe('12 AM');
  });
});

describe('a wall-clock time typed for the shop', () => {
  it('round-trips an ordinary time', () => {
    expect(shopWallTimeOf('2026-11-10T02:30:00.000Z', LA)).toBe('2026-11-09T18:30');
    expect(shopWallTimeToInstant('2026-11-09T18:30', LA)).toBe('2026-11-10T02:30:00.000Z');
    expect(toLocalInput('2026-11-10T02:30:00.000Z')).toBe('2026-11-09T18:30');
    expect(fromLocalInput('2026-11-11T10:00')).toBe('2026-11-11T18:00:00.000Z');
  });

  it('spring forward: 2:30 AM never happened; it is read as 3:30 AM PDT', () => {
    expect(readShopWallTime('2026-03-08T02:30', LA)).toEqual({
      kind: 'skipped',
      after: '2026-03-08T10:30:00.000Z',
    });
    expect(shopWallTimeOf('2026-03-08T10:30:00.000Z', LA)).toBe('2026-03-08T03:30');
    expect(fromLocalInput('2026-03-08T02:30')).toBe('2026-03-08T10:30:00.000Z');
    // Either side of the gap is one instant.
    expect(readShopWallTime('2026-03-08T01:59', LA)).toEqual({
      kind: 'ok',
      instant: '2026-03-08T09:59:00.000Z',
    });
    expect(readShopWallTime('2026-03-08T03:00', LA)).toEqual({
      kind: 'ok',
      instant: '2026-03-08T10:00:00.000Z',
    });
  });

  it('fall back: 1:30 AM happened twice; both are known and the first is used', () => {
    expect(readShopWallTime('2026-11-01T01:30', LA)).toEqual({
      kind: 'repeated',
      earlier: '2026-11-01T08:30:00.000Z', // PDT
      later: '2026-11-01T09:30:00.000Z', // PST
    });
    expect(fromLocalInput('2026-11-01T01:30')).toBe('2026-11-01T08:30:00.000Z');
    expect(toLocalInput('2026-11-01T09:30:00.000Z')).toBe('2026-11-01T01:30');
    expect(readShopWallTime('2026-11-01T02:00', LA)).toEqual({
      kind: 'ok',
      instant: '2026-11-01T10:00:00.000Z',
    });
  });

  it('refuses text that is not a time', () => {
    expect(readShopWallTime('', LA)).toEqual({ kind: 'invalid' });
    expect(readShopWallTime('2026-02-31T10:00', LA)).toEqual({ kind: 'invalid' });
    expect(readShopWallTime('2026-11-01T25:00', LA)).toEqual({ kind: 'invalid' });
    expect(() => fromLocalInput('soon')).toThrow(RangeError);
  });
});

describe('screens on a PC in another zone', () => {
  let hub: FakeHub;
  const OWNER = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW'] };
  beforeEach(() => {
    hub = new FakeHub()
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: OWNER })
      .on('GET', '/v1/reports/sales', { status: 500, body: {} });
    // 2:30 AM Saturday 14 November in Los Angeles; 7:30 PM Saturday in Tokyo.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-14T10:30:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as { fetch?: unknown }).fetch;
  });

  const lastSalesCall = () =>
    hub.calls.filter((c) => c.url.startsWith('/v1/reports/summary?')).at(-1)?.url;

  it("Reports opens on the shop's business day (Friday), not this PC's date", async () => {
    hub
      .on('GET', '/v1/health', {
        status: 200,
        body: {
          locationId: 'main',
          location: { id: 'loc', name: "Cassidy's", timeZone: LA, businessDayCutoff: '04:00' },
        },
      })
      .install();
    renderApp();
    await screen.findByRole('region', { name: 'Sales reports' });
    await waitFor(() => {
      expect(lastSalesCall()).toBe('/v1/reports/summary?from=2026-11-13&to=2026-11-13');
    });
    // The print heading carries the shop, the report, the day and the shop's time.
    const heading = screen.getByTestId('print-heading');
    expect(heading.textContent).toContain("Cassidy's");
    expect(heading.textContent).toContain('Sales reports: 2026-11-13');
    expect(heading.textContent).toContain('Printed Nov 14, 2026, 2:30 AM');
  });

  it('follows the zone and cutoff the hub reports, read from GET /v1/health', async () => {
    hub
      .on('GET', '/v1/health', {
        status: 200,
        body: {
          locationId: 'main',
          location: {
            id: 'loc',
            name: 'Elsewhere',
            timeZone: 'America/New_York',
            businessDayCutoff: '05:00',
          },
        },
      })
      .install();
    renderApp();
    const page = await screen.findByRole('region', { name: 'Sales reports' });
    // 5:30 AM in New York, past a 5 AM cutoff: Saturday.
    await waitFor(() => {
      expect(lastSalesCall()).toBe('/v1/reports/summary?from=2026-11-14&to=2026-11-14');
    });
    expect(within(page).getByText(/the day runs to 5 AM/)).toBeTruthy();
  });

  it('a picked range stays when the hub answers', async () => {
    hub
      .on('GET', '/v1/health', {
        status: 200,
        body: { location: { timeZone: LA, businessDayCutoff: '04:00', name: 'x', id: 'l' } },
      })
      .install();
    renderApp();
    const page = await screen.findByRole('region', { name: 'Sales reports' });
    fireEvent.click(within(page).getByRole('button', { name: 'Yesterday' }));
    await waitFor(() => {
      expect(lastSalesCall()).toBe('/v1/reports/summary?from=2026-11-12&to=2026-11-12');
    });
  });

  it('menu versions show the publish time on the shop clock', async () => {
    hub
      .on('GET', '/v1/admin/menu/versions', {
        status: 200,
        body: {
          versions: [
            {
              menuVersionId: '00000000-0000-7000-8000-000000000002',
              version: 2,
              publishedAt: '2026-11-14T02:05:00.000Z',
              notes: null,
            },
          ],
        },
      })
      .install();
    renderApp();
    fireEvent.click(await navItem('Versions'));
    // 6:05 PM Friday in Los Angeles; this PC would have said 11:05 AM Saturday.
    expect(await screen.findByText('Nov 13, 2026, 6:05 PM')).toBeTruthy();
  });
});

// Wave 24 leftover: what the time clock says under a punch typed on a clock-change night.
describe('a typed time on the nights the clocks change (on this Tokyo PC)', () => {
  const LOS_ANGELES = 'America/Los_Angeles';
  it('the skipped hour: when the clocks went forward and what will be saved', () => {
    expect(wallTimeNote('2026-03-08T02:30', LOS_ANGELES)).toBe(
      'This time does not exist on this day: clocks went forward at 2:00 AM. It will be saved as 3:30 AM.',
    );
    expect(wallTimeNote('2026-03-08T02:00', LOS_ANGELES)).toBe(
      'This time does not exist on this day: clocks went forward at 2:00 AM. It will be saved as 3:00 AM.',
    );
  });
  it('the repeated hour: the first of the two', () => {
    expect(wallTimeNote('2026-11-01T01:30', LOS_ANGELES)).toBe(
      'This time happens twice on this day. It will be saved as the first one.',
    );
  });
  it('any other time, or text that is not a time, says nothing', () => {
    expect(wallTimeNote('2026-03-08T03:00', LOS_ANGELES)).toBeUndefined();
    expect(wallTimeNote('2026-11-01T02:00', LOS_ANGELES)).toBeUndefined();
    expect(wallTimeNote('2026-11-09T19:30', LOS_ANGELES)).toBeUndefined();
    expect(wallTimeNote('not a time', LOS_ANGELES)).toBeUndefined();
  });
  it('names a business day without the PC zone moving it', () => {
    expect(formatBusinessDate('2026-11-14')).toBe('Nov 14');
    expect(formatBusinessWeekday('2026-11-13')).toBe('Fri');
  });
});
