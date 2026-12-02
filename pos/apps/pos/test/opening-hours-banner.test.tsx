import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { MenuDocument } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { LastOrderBanner, outsideHoursText } from '../src/order/LastOrderBanner';

// Q-27 (owner, 2026-11-23): 11 am to 10 pm Sunday to Thursday, 11 to 11 Friday and Saturday.
// Outside them the counter still works (the hub never refuses it); the screen says so.
const menu = cassidysMenu('loc_hub');
const TZ = 'America/Los_Angeles';
const at = (iso: string) => new Date(iso);
const text = (iso: string, hours: MenuDocument['hours'] = menu.hours) =>
  outsideHoursText(hours, at(iso), TZ);

describe('opening-hours banner (Q-27)', () => {
  // 2026-11-23 is a Monday, 2026-11-27 a Friday, 2026-11-28 a Saturday, 2026-11-29 a Sunday.
  it('says nothing while the shop is open: from 11:00 until closing, not at it', () => {
    expect(text('2026-11-23T11:00:00-08:00')).toBe(undefined);
    expect(text('2026-11-23T21:59:00-08:00')).toBe(undefined);
    expect(text('2026-11-27T22:59:00-08:00')).toBe(undefined);
    expect(text('2026-11-28T22:59:00-08:00')).toBe(undefined);
  });

  it('before opening and from closing time on, names the day and its hours', () => {
    expect(text('2026-11-23T10:59:00-08:00')).toBe(
      'Outside opening hours: Monday 11:00 am to 10:00 pm',
    );
    expect(text('2026-11-23T22:00:00-08:00')).toBe(
      'Outside opening hours: Monday 11:00 am to 10:00 pm',
    );
    expect(text('2026-11-27T23:00:00-08:00')).toBe(
      'Outside opening hours: Friday 11:00 am to 11:00 pm',
    );
    // Sunday 00:30: Saturday's hours ended at 11:00 pm; today's are Sunday's.
    expect(text('2026-11-29T00:30:00-08:00')).toBe(
      'Outside opening hours: Sunday 11:00 am to 10:00 pm',
    );
  });

  it('a range past midnight covers the small hours of the next day only', () => {
    const late: MenuDocument['hours'] = { SAT: [{ open: '11:00', close: '01:00' }] };
    expect(text('2026-11-28T23:30:00-08:00', late)).toBe(undefined);
    expect(text('2026-11-29T00:30:00-08:00', late)).toBe(undefined); // Sunday, via Saturday
    expect(text('2026-11-29T01:00:00-08:00', late)).toBe('Outside opening hours: closed on Sunday');
    // Saturday 00:30 is not open: tonight's range starts at 11:00 and Friday has none.
    expect(text('2026-11-28T00:30:00-08:00', late)).toBe(
      'Outside opening hours: Saturday 11:00 am to 1:00 am',
    );
  });

  it('two ranges in a day are both named; no hours at all shows nothing', () => {
    const split: MenuDocument['hours'] = {
      WED: [
        { open: '11:00', close: '14:00' },
        { open: '17:00', close: '21:00' },
      ],
    };
    expect(text('2026-11-25T15:00:00-08:00', split)).toBe(
      'Outside opening hours: Wednesday 11:00 am to 2:00 pm and 5:00 pm to 9:00 pm',
    );
    expect(text('2026-11-25T03:00:00-08:00', {})).toBe(undefined);
    expect(outsideHoursText(undefined, at('2026-11-25T03:00:00-08:00'), TZ)).toBe(undefined);
  });

  it('daylight saving does not move it', () => {
    // 2026-03-08 is the Sunday the clocks go forward: 18:00Z is 11:00 PDT, 17:59Z is 10:59.
    expect(text('2026-03-08T18:00:00Z')).toBe(undefined);
    expect(text('2026-03-08T17:59:00Z')).toBe('Outside opening hours: Sunday 11:00 am to 10:00 pm');
  });

  it('shows one banner: the hours when closed, the last-order time in the last ten minutes', () => {
    const { rerender } = render(
      <LastOrderBanner
        menu={menu}
        fulfillmentType="PICKUP"
        now={at('2026-11-23T21:55:00-08:00')}
      />,
    );
    expect(screen.getAllByRole('status').map((b) => b.textContent)).toEqual([
      'Past last order time, 9:50 pm',
    ]);
    rerender(
      <LastOrderBanner
        menu={menu}
        fulfillmentType="PICKUP"
        now={at('2026-11-23T22:05:00-08:00')}
      />,
    );
    expect(screen.getAllByRole('status').map((b) => b.textContent)).toEqual([
      'Outside opening hours: Monday 11:00 am to 10:00 pm',
    ]);
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe('Opening hours');
    rerender(
      <LastOrderBanner
        menu={menu}
        fulfillmentType="PICKUP"
        now={at('2026-11-23T12:00:00-08:00')}
      />,
    );
    expect(screen.queryByRole('status')).toBe(null);
  });

  it('an order for later is judged at its own time', () => {
    render(
      <LastOrderBanner
        menu={menu}
        fulfillmentType="PICKUP"
        scheduledAt="2026-11-24T09:00:00-08:00"
        now={at('2026-11-23T12:00:00-08:00')}
      />,
    );
    expect(screen.getByRole('status').textContent).toBe(
      'Outside opening hours: Tuesday 11:00 am to 10:00 pm',
    );
  });
});
