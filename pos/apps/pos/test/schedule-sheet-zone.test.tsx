import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ScheduleSheet } from '../src/orderType/ScheduleSheet';
import { forgetShopTimeZone, rememberShopTimeZone } from '../src/shell/shopTime';

/** Audit A5-02: the future-order picker reads the time on the shop's clock. */
afterEach(() => {
  forgetShopTimeZone();
});

function renderSheet() {
  const onSubmit = vi.fn();
  render(<ScheduleSheet open busy={false} onClose={vi.fn()} onSubmit={onSubmit} />);
  const input = screen.getByLabelText('Date and time');
  return {
    onSubmit,
    type: (value: string) => {
      fireEvent.change(input, { target: { value } });
    },
    start: () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start future order' }));
    },
  };
}

describe('future order time in the shop zone', () => {
  it('sends the time with the shop offset from the hub', () => {
    rememberShopTimeZone('America/Los_Angeles');
    const sheet = renderSheet();
    sheet.type('2026-11-20T17:30');
    sheet.start();
    expect(sheet.onSubmit).toHaveBeenCalledWith('2026-11-20T17:30:00-08:00');
  });

  it('refuses a time the clocks skip, in plain words', () => {
    rememberShopTimeZone('America/Los_Angeles');
    const sheet = renderSheet();
    sheet.type('2027-03-14T02:30');
    sheet.start();
    expect(sheet.onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(
      'That time does not exist on this day: the clocks go forward.',
    );
  });

  it('says which one is used in the repeated hour, and sends the first', () => {
    rememberShopTimeZone('America/Los_Angeles');
    const sheet = renderSheet();
    sheet.type('2027-11-07T01:30');
    expect(screen.getByText(/comes twice on this day: the clocks go back/)).toBeTruthy();
    sheet.start();
    expect(sheet.onSubmit).toHaveBeenCalledWith('2027-11-07T01:30:00-07:00');
  });
});
