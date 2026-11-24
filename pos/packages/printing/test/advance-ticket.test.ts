import { describe, expect, it } from 'vitest';
import {
  kitchenTicket,
  textPreview,
  type KitchenOrder,
  type KitchenTicketOptions,
} from '../src/index';

/**
 * Owner request 2026-11-09: an order taken ahead of time prints the moment it is taken, as a
 * ticket for the wall, so the shop knows the day before and can prepare extra dough and help.
 * The day and time lead the ticket; a change prints the whole order again to replace the one
 * on the wall; a cancellation says to take it down. No customer name on a wall.
 */
const order: KitchenOrder = {
  displayNumber: 17,
  fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-14T01:30:00Z', note: 'Birthday party' },
  lines: [
    { lineId: 'a', quantity: 10, kitchen: { name: 'LG PEPPERONI', modifiers: [] } },
    { lineId: 'b', quantity: 4, kitchen: { name: 'LG CHEESE', modifiers: [] } },
  ],
  complimentary: [],
};
const options: KitchenTicketOptions = {
  columns: 48,
  station: 'MAKE LINE',
  sentAt: '2026-11-10T19:05:00Z',
  timeZone: 'America/Los_Angeles',
  advance: true,
};
const text = (o: KitchenOrder, extra: Partial<KitchenTicketOptions> = {}) =>
  textPreview(kitchenTicket(o, { ...options, ...extra }));

describe('advance order ticket (for the wall)', () => {
  it('leads with ADVANCE ORDER and the day and time, large, then how much to prepare', () => {
    const doc = kitchenTicket(order, options);
    const texts = doc.lines.map((l) => l.text);
    expect(texts[0]).toBe('ADVANCE ORDER');
    expect(doc.lines[0]).toMatchObject({ bold: true, invert: true });
    // Friday 13 November, 5:30 PM in the shop's time zone (01:30 UTC on the 14th).
    expect(doc.lines.find((l) => l.text === 'FRI NOV 13')).toMatchObject({ scale: 2 });
    expect(doc.lines.find((l) => l.text === '5:30 PM')).toMatchObject({ scale: 2 });
    expect(texts).toContain('14 ITEMS');
    expect(texts).toContain('10x LG PEPPERONI');
    expect(texts).toContain('4x LG CHEESE');
    expect(texts).toContain('ORDER NOTE: Birthday party');
    expect(texts).toContain('Prints again on the day, at the first sign-in');
    expect(text(order)).toMatchSnapshot();
  });

  it('a change prints the whole order again, to replace the ticket on the wall', () => {
    const changed: KitchenOrder = {
      ...order,
      lines: [{ lineId: 'a', quantity: 12, kitchen: { name: 'LG PEPPERONI', modifiers: [] } }],
    };
    const out = text(changed, { previous: order });
    expect(out).toContain('CHANGED: REPLACE THE TICKET ON THE WALL');
    expect(out).toContain('12x LG PEPPERONI');
    expect(out).toContain('12 ITEMS');
    // The whole order, not a list of edits.
    expect(out).not.toMatch(/REMOVE|ADD /);
    expect(out).not.toContain('LG CHEESE');
  });

  it('a cancellation says to take it down', () => {
    const out = text(order, { cancelled: true });
    expect(out).toContain('CANCELLED: TAKE IT OFF THE WALL');
    expect(out).not.toContain('Prints again');
  });

  it('a new time on a changed ticket shows the new day and time', () => {
    const moved: KitchenOrder = {
      ...order,
      fulfillment: { ...order.fulfillment, scheduledAt: '2026-11-15T19:00:00Z' },
    };
    const out = text(moved, { previous: order });
    expect(out).toContain('SUN NOV 15');
    expect(out).toContain('11:00 AM');
    expect(out).not.toContain('FRI NOV 13');
  });

  it('an order moved or started early says to take the wall copy down, without saying cancelled', () => {
    const out = text(order, { cancelled: true, wallMoved: true });
    expect(out).toContain('TAKE IT OFF THE WALL: ORDER MOVED OR STARTED');
    expect(out).not.toContain('CANCELLED');
    expect(out).not.toContain('Prints again');
  });

  it('a change that leaves nothing for this station says to take its copy down', () => {
    const out = text({ ...order, lines: [] }, { previous: order });
    expect(out).toContain('TAKE IT DOWN: NO ITEMS FOR THIS STATION');
    expect(out).not.toContain('CHANGED');
    expect(out).not.toContain('Prints again');
  });

  it('fits a 32-column printer', () => {
    const doc = kitchenTicket(order, { ...options, columns: 32 });
    expect(doc.lines.every((l) => l.text.length * l.scale <= 32)).toBe(true);
  });

  // Q-79: an order taken for a later day has no number until its day.
  it('without a number yet: the day and time name it, the number comes on the day, no name', () => {
    const ahead: KitchenOrder = { ...order, displayNumber: null };
    const out = text(ahead);
    expect(out).toContain('FRI NOV 13');
    expect(out).toContain('5:30 PM');
    expect(out).toContain('PICKUP - NUMBER GIVEN ON THE DAY');
    expect(out).not.toContain('#');
    expect(out).not.toContain('null');
    expect(out).toMatchSnapshot();
    const narrow = kitchenTicket(ahead, { ...options, columns: 32 });
    expect(narrow.lines.every((l) => l.text.length * l.scale <= 32)).toBe(true);
  });

  it('only the wall copy may go out without a number', () => {
    expect(() =>
      kitchenTicket({ ...order, displayNumber: null }, { ...options, advance: false }),
    ).toThrow('A submitted order number is required');
  });
});
