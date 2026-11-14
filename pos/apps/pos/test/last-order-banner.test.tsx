import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { MenuDocument } from '@cassidys/contracts';
import { LastOrderBanner, pastLastOrderText } from '../src/order/LastOrderBanner';

// w68: past the last-order time the counter still works; the screen only says so.
const lastOrder: MenuDocument['lastOrder'] = {
  TUE: { allOrders: '21:50', delivery: '21:00' },
  FRI: { allOrders: '22:50', delivery: '22:00' },
};
const TZ = 'America/Los_Angeles';
const at = (iso: string) => new Date(iso);

describe('last-order banner (w68)', () => {
  it('says nothing before the time and names the time after it', () => {
    expect(pastLastOrderText(lastOrder, at('2026-11-10T21:49:00-08:00'), TZ, 'PICKUP')).toBe(
      undefined,
    );
    expect(pastLastOrderText(lastOrder, at('2026-11-10T21:50:00-08:00'), TZ, 'PICKUP')).toBe(
      'Past last order time, 9:50 pm',
    );
    expect(pastLastOrderText(lastOrder, at('2026-11-10T20:59:00-08:00'), TZ, 'DELIVERY')).toBe(
      undefined,
    );
    expect(pastLastOrderText(lastOrder, at('2026-11-10T21:00:00-08:00'), TZ, 'DELIVERY')).toBe(
      'Past last delivery order time, 9:00 pm',
    );
  });

  it('after midnight is still the night before; 04:00 starts the next day', () => {
    // Saturday 00:30 is Friday night (limit 10:50 pm); Saturday has no entry here.
    expect(pastLastOrderText(lastOrder, at('2026-11-14T00:30:00-08:00'), TZ, 'PICKUP')).toBe(
      'Past last order time, 10:50 pm',
    );
    expect(pastLastOrderText(lastOrder, at('2026-11-14T04:00:00-08:00'), TZ, 'PICKUP')).toBe(
      undefined,
    );
  });

  it('no setting, or a day without one, shows nothing; daylight saving does not move it', () => {
    expect(pastLastOrderText({}, at('2026-11-10T23:00:00-08:00'), TZ, 'PICKUP')).toBe(undefined);
    expect(pastLastOrderText(undefined, at('2026-11-10T23:00:00-08:00'), TZ, 'PICKUP')).toBe(
      undefined,
    );
    // 2026-11-11 05:50Z is Tuesday 21:50 PST (clocks went back on 2026-11-01).
    expect(pastLastOrderText(lastOrder, at('2026-11-11T05:50:00Z'), TZ, 'PICKUP')).toBe(
      'Past last order time, 9:50 pm',
    );
    expect(pastLastOrderText(lastOrder, at('2026-11-11T05:49:00Z'), TZ, 'PICKUP')).toBe(undefined);
  });

  it('renders a plain status banner, judging a scheduled order at its own time', () => {
    const { rerender } = render(
      <LastOrderBanner
        menu={{ lastOrder }}
        fulfillmentType="PICKUP"
        now={at('2026-11-10T22:30:00-08:00')}
      />,
    );
    expect(screen.getByRole('status').textContent).toBe('Past last order time, 9:50 pm');
    rerender(
      <LastOrderBanner
        menu={{ lastOrder }}
        fulfillmentType="PICKUP"
        scheduledAt="2026-11-11T20:00:00.000Z"
        now={at('2026-11-10T22:30:00-08:00')}
      />,
    );
    expect(screen.queryByRole('status')).toBeNull();
  });
});
