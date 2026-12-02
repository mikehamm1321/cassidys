import { describe, expect, it } from 'vitest';
import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { shopHoursMenu } from './fixtures/shop-hours';
import {
  addOpening,
  hoursNotes,
  removeOpening,
  setDayOpen,
  setHoursOn,
  setLastOrder,
  setOpening,
  STARTING_HOURS,
  WEEK,
} from '../src/model/storeHours';
import { sectionOf } from '../src/model/issues';

// R-100 (2026-11-23): the back office showed the opening hours as text that could not be
// changed. These are the edits the hours editor makes, as plain functions of the menu.
type Hours = MenuDocument['hours'];
const day = (open: string, close: string) => [{ open, close }];
const valid = (hours: Hours, lastOrder: MenuDocument['lastOrder'] = {}) =>
  MenuDocumentSchema.safeParse({ ...shopHoursMenu(), hours, lastOrder }).success;

describe('the hours editor’s edits', () => {
  it('lists the week from Sunday, as the owner says it', () => {
    expect(WEEK.map((d) => d.day)).toEqual(['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']);
    expect(WEEK[0]).toEqual({ day: 'SUN', name: 'Sunday' });
  });

  it('switching hours on starts every day at 11:00 to 22:00; off removes them all', () => {
    const on = setHoursOn({}, true);
    expect(Object.keys(on)).toHaveLength(7);
    for (const { day: d } of WEEK) expect(on[d]).toEqual([STARTING_HOURS]);
    expect(STARTING_HOURS).toEqual({ open: '11:00', close: '22:00' });
    expect(setHoursOn(on, false)).toEqual({});
    // Hours that are there are not reset by switching on again.
    const owners: Hours = { MON: day('12:00', '20:00') };
    expect(setHoursOn(owners, true)).toBe(owners);
    expect(valid(on)).toBe(true);
  });

  it('closes a day and opens it again with the starting hours; other days are untouched', () => {
    const hours: Hours = { MON: day('11:00', '22:00'), TUE: day('11:00', '22:00') };
    const closed = setDayOpen(hours, 'MON', false);
    expect(closed).toEqual({ MON: [], TUE: day('11:00', '22:00') });
    expect(setDayOpen(closed, 'MON', true)).toEqual(hours);
    // A day that was never listed is closed to the hub; opening it lists it.
    expect(setDayOpen(hours, 'WED', true).WED).toEqual([STARTING_HOURS]);
    expect(hours).toEqual({ MON: day('11:00', '22:00'), TUE: day('11:00', '22:00') });
  });

  it('changes one end of one opening', () => {
    const hours: Hours = { FRI: day('11:00', '22:00') };
    expect(setOpening(hours, 'FRI', 0, { close: '23:00' })).toEqual({
      FRI: day('11:00', '23:00'),
    });
    expect(setOpening(hours, 'FRI', 0, { open: '10:30' }).FRI).toEqual(day('10:30', '22:00'));
    expect(hours.FRI).toEqual(day('11:00', '22:00'));
  });

  it('adds a second opening after the first and removes one; the last one cannot be removed', () => {
    const hours: Hours = { WED: day('11:00', '14:00') };
    const two = addOpening(hours, 'WED');
    expect(two.WED).toEqual([
      { open: '11:00', close: '14:00' },
      { open: '17:00', close: '22:00' },
    ]);
    expect(valid(two)).toBe(true);
    expect(removeOpening(two, 'WED', 0).WED).toEqual(day('17:00', '22:00'));
    // Closing a day is the switch, not removing its last opening.
    expect(removeOpening(hours, 'WED', 0)).toBe(hours);
  });

  it('sets, changes and clears the last-order times of a day', () => {
    const none: MenuDocument['lastOrder'] = {};
    const set = setLastOrder(none, 'MON', { allOrders: '21:50' });
    expect(set).toEqual({ MON: { allOrders: '21:50' } });
    const both = setLastOrder(set, 'MON', { delivery: '21:00' });
    expect(both).toEqual({ MON: { allOrders: '21:50', delivery: '21:00' } });
    expect(valid({}, both)).toBe(true);
    // Clearing the delivery time keeps the day's limit; clearing the limit removes the day.
    expect(setLastOrder(both, 'MON', { delivery: '' })).toEqual({ MON: { allOrders: '21:50' } });
    expect(setLastOrder(both, 'MON', { allOrders: '' })).toEqual({});
    // A delivery time alone means nothing to the hub: it waits for the day's limit.
    expect(setLastOrder(none, 'MON', { delivery: '21:00' })).toEqual({});
    expect(both).toEqual({ MON: { allOrders: '21:50', delivery: '21:00' } });
  });
});

describe('what the hours editor points out (never a refusal)', () => {
  it('says nothing about the owner’s hours and last orders', () => {
    const menu = shopHoursMenu();
    expect(hoursNotes(menu.hours, menu.lastOrder)).toEqual([]);
  });

  it('a last order after closing, on a closed day, or a delivery limit after the order limit', () => {
    const hours: Hours = {
      MON: day('11:00', '22:00'),
      TUE: [],
      SAT: day('11:00', '01:00'),
      SUN: day('11:00', '22:00'),
    };
    expect(
      hoursNotes(hours, {
        MON: { allOrders: '22:30' },
        TUE: { allOrders: '21:50' },
        // Saturday closes at 1:00 am: 00:30 is before closing, 01:30 would not be.
        SAT: { allOrders: '00:30' },
        SUN: { allOrders: '21:00', delivery: '21:30' },
      }),
    ).toEqual([
      'Sunday: the last delivery order (21:30) is after the last order (21:00), so it changes nothing.',
      'Monday: the last order (22:30) is after closing (22:00).',
      'Tuesday: a last order is set (21:50) but the day is closed.',
    ]);
    expect(hoursNotes(hours, { SAT: { allOrders: '01:30' } })).toEqual([
      'Saturday: the last order (01:30) is after closing (01:00).',
    ]);
  });

  it('an opening that ends when it starts, and two openings that overlap', () => {
    expect(hoursNotes({ MON: day('11:00', '11:00') }, {})).toEqual([
      'Monday: an opening starts and ends at 11:00, so the shop never opens then.',
    ]);
    expect(
      hoursNotes(
        {
          WED: [
            { open: '11:00', close: '15:00' },
            { open: '14:00', close: '22:00' },
          ],
        },
        {},
      ),
    ).toEqual(['Wednesday: two openings overlap (11:00 to 15:00 and 14:00 to 22:00).']);
  });

  it('an evening last order before a closing after midnight, and a split day, are fine', () => {
    // Saturday closes at 1:00 am: 23:30 is well before it, though "23:30" reads later.
    expect(hoursNotes({ SAT: day('11:00', '01:00') }, { SAT: { allOrders: '23:30' } })).toEqual([]);
    // Lunch and dinner: the last order is held against the day's latest closing, not lunch's.
    const split: Hours = {
      WED: [
        { open: '11:00', close: '14:00' },
        { open: '17:00', close: '22:00' },
      ],
    };
    expect(hoursNotes(split, { WED: { allOrders: '21:50' } })).toEqual([]);
    expect(hoursNotes(split, { WED: { allOrders: '22:10' } })).toEqual([
      'Wednesday: the last order (22:10) is after closing (22:00).',
    ]);
  });

  it('with no opening hours at all, a last order is fine and nothing is said', () => {
    expect(hoursNotes({}, { MON: { allOrders: '21:50' } })).toEqual([]);
  });
});

describe('where a problem with the hours is shown', () => {
  it('opening hours and last-order times both belong to Store hours', () => {
    expect(sectionOf('hours.MON.0.open')).toBe('hours');
    expect(sectionOf('lastOrder.MON.allOrders')).toBe('hours');
  });
});
