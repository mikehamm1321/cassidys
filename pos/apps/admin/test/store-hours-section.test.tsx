import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { shopHoursMenu } from './fixtures/shop-hours';
import { EditorReadOnly } from '../src/components/fields';
import { HoursSection } from '../src/components/sections/HoursSection';
import { IssueIndex, NO_ISSUES } from '../src/model/issues';
import { smallMenu } from './fixtures/menu';

// R-100 (2026-11-23): the owner's hours could be read in the back office and not changed.
let latest: MenuDocument | undefined;
function Harness({ initial, issues = NO_ISSUES }: { initial: MenuDocument; issues?: IssueIndex }) {
  const [doc, setDoc] = useState(initial);
  latest = doc;
  return <HoursSection doc={doc} onChange={setDoc} issues={issues} />;
}
const dayOf = (name: string) => within(screen.getByRole('group', { name }));
const setTime = (name: string, label: string, value: string) => {
  fireEvent.change(dayOf(name).getByLabelText(label), { target: { value } });
};
const shop = () => shopHoursMenu();

describe('store hours in the back office (R-100)', () => {
  it('shows the owner’s hours and last orders, a day to a row, Sunday first', () => {
    render(<Harness initial={shop()} />);
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual([
      'Sunday',
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
    ]);
    const friday = dayOf('Friday');
    expect(friday.getByLabelText<HTMLInputElement>('Opens').value).toBe('11:00');
    expect(friday.getByLabelText<HTMLInputElement>('Closes').value).toBe('23:00');
    expect(friday.getByLabelText<HTMLInputElement>('Last order').value).toBe('22:50');
    expect(friday.getByLabelText<HTMLInputElement>('Last delivery order').value).toBe('22:00');
    expect(dayOf('Sunday').getByLabelText<HTMLInputElement>('Closes').value).toBe('22:00');
    expect(screen.getByRole('switch', { name: 'The shop has opening hours' })).toBeTruthy();
    // Nothing to point out about them.
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('changes a closing time and a last order in the draft, and the menu is still valid', () => {
    render(<Harness initial={shop()} />);
    setTime('Sunday', 'Closes', '21:00');
    setTime('Sunday', 'Last order', '20:50');
    expect(latest?.hours.SUN).toEqual([{ open: '11:00', close: '21:00' }]);
    expect(latest?.lastOrder.SUN).toEqual({ allOrders: '20:50', delivery: '21:00' });
    expect(latest?.hours.MON).toEqual([{ open: '11:00', close: '22:00' }]);
    expect(MenuDocumentSchema.safeParse(latest).success).toBe(true);
    // The delivery limit is now after the order limit: pointed out, not refused.
    expect(screen.getByRole('status').textContent).toContain(
      'Sunday: the last delivery order (21:00) is after the last order (20:50), so it changes nothing.',
    );
  });

  it('closes a day: its times go, it says Closed, and it opens again', () => {
    render(<Harness initial={shop()} />);
    const monday = dayOf('Monday');
    fireEvent.click(monday.getByRole('switch', { name: 'Open on Monday' }));
    expect(latest?.hours.MON).toEqual([]);
    expect(monday.queryByLabelText('Opens')).toBeNull();
    expect(monday.getByRole('switch', { name: 'Open on Monday' }).textContent).toBe('Closed');
    // Monday still has a last order: said, since nothing is taken on a closed day.
    expect(screen.getByRole('status').textContent).toContain(
      'Monday: a last order is set (21:50) but the day is closed.',
    );
    fireEvent.click(monday.getByRole('switch', { name: 'Open on Monday' }));
    expect(latest?.hours.MON).toEqual([{ open: '11:00', close: '22:00' }]);
  });

  it('a second opening for a split day, and taking it away', () => {
    render(<Harness initial={shop()} />);
    const wed = dayOf('Wednesday');
    setTime('Wednesday', 'Closes', '14:00');
    fireEvent.click(wed.getByRole('button', { name: 'Add another opening on Wednesday' }));
    expect(latest?.hours.WED).toEqual([
      { open: '11:00', close: '14:00' },
      { open: '17:00', close: '22:00' },
    ]);
    setTime('Wednesday', 'Opens (2nd)', '16:30');
    expect(latest?.hours.WED?.[1]).toEqual({ open: '16:30', close: '22:00' });
    fireEvent.click(wed.getByRole('button', { name: 'Remove the 2nd opening on Wednesday' }));
    expect(latest?.hours.WED).toEqual([{ open: '11:00', close: '14:00' }]);
    // One opening has no Remove: closing the day is the switch.
    expect(wed.queryByRole('button', { name: /Remove/ })).toBeNull();
  });

  it('a menu with no hours says so, and switching them on gives every day 11:00 to 22:00', () => {
    render(<Harness initial={smallMenu()} />);
    // Each day still has its row, for the last-order times; there are no opening times.
    expect(screen.getAllByRole('group')).toHaveLength(7);
    expect(screen.queryByLabelText('Opens')).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Open on Monday' })).toBeNull();
    expect(screen.getByText(/take orders at any hour/)).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'The shop has opening hours' }));
    expect(Object.keys(latest?.hours ?? {})).toHaveLength(7);
    expect(latest?.hours.SAT).toEqual([{ open: '11:00', close: '22:00' }]);
    expect(screen.getAllByRole('group')).toHaveLength(7);
    // Last orders can be set with or without hours; the delivery one waits for the day's limit.
    const sat = dayOf('Saturday');
    expect(sat.getByLabelText<HTMLInputElement>('Last delivery order').disabled).toBe(true);
    setTime('Saturday', 'Last order', '21:50');
    expect(latest?.lastOrder).toEqual({ SAT: { allOrders: '21:50' } });
    expect(sat.getByLabelText<HTMLInputElement>('Last delivery order').disabled).toBe(false);
  });

  it('switching the hours off asks first, since it opens the website at every hour', () => {
    render(<Harness initial={shop()} />);
    fireEvent.click(screen.getByRole('switch', { name: 'The shop has opening hours' }));
    // Not yet: the hours are still there.
    expect(Object.keys(latest?.hours ?? {})).toHaveLength(7);
    fireEvent.click(screen.getByRole('button', { name: 'Keep the hours' }));
    expect(Object.keys(latest?.hours ?? {})).toHaveLength(7);
    fireEvent.click(screen.getByRole('switch', { name: 'The shop has opening hours' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove all opening hours' }));
    expect(latest?.hours).toEqual({});
    // The last-order times are another setting and stay.
    expect(latest?.lastOrder.FRI).toEqual({ allOrders: '22:50', delivery: '22:00' });
  });

  it('shows a time the hub would refuse beside its day', () => {
    const bad = shop();
    bad.hours.TUE = [{ open: '', close: '22:00' }];
    render(
      <Harness
        initial={bad}
        issues={new IssueIndex([{ path: 'hours.TUE.0.open', message: 'HH:MM, 24-hour' }])}
      />,
    );
    expect(dayOf('Tuesday').getByRole('alert').textContent).toContain('Opens');
    expect(dayOf('Monday').queryByRole('alert')).toBeNull();
  });

  it('someone who may only look can read every time and change none', () => {
    render(
      <EditorReadOnly value={true}>
        <Harness initial={shop()} />
      </EditorReadOnly>,
    );
    const friday = dayOf('Friday');
    expect(friday.getByLabelText<HTMLInputElement>('Closes').disabled).toBe(true);
    expect(friday.getByLabelText<HTMLInputElement>('Closes').value).toBe('23:00');
    expect(friday.queryByRole('button', { name: /Add another opening/ })).toBeNull();
    expect(
      screen.getByRole<HTMLButtonElement>('switch', { name: 'The shop has opening hours' })
        .disabled,
    ).toBe(true);
  });
});
