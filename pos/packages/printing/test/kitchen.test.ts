import { describe, expect, it } from 'vitest';
import {
  kitchenTicket,
  textPreview,
  type KitchenOrder,
  type KitchenTicketOptions,
} from '../src/index';

const line = (name = 'LG CHEESE', quantity = 1): KitchenOrder['lines'][number] => ({
  lineId: 'pizza',
  quantity,
  kitchen: { name, modifiers: [] },
});
const base: KitchenOrder = {
  displayNumber: 42,
  fulfillment: { type: 'PICKUP' },
  lines: [line()],
  complimentary: [],
};
const options: KitchenTicketOptions = {
  columns: 48,
  station: 'MAKE LINE',
  sentAt: '2026-11-07T18:05:00Z',
  timeZone: 'UTC',
};
const cases: {
  name: string;
  order: KitchenOrder;
  options?: Partial<KitchenTicketOptions>;
  body: string[];
  heading?: string;
  banner?: string;
}[] = [
  { name: 'pickup', order: base, body: ['1x LG CHEESE'] },
  {
    name: 'delivery promised time',
    order: { ...base, fulfillment: { type: 'DELIVERY' } },
    options: { promisedAt: '2026-11-07T18:30:00Z' },
    heading: 'DELIVERY #42',
    body: ['PROMISED 18:30', '1x LG CHEESE'],
  },
  {
    name: 'dine in table',
    order: { ...base, fulfillment: { type: 'DINE_IN', tableNumber: '4' } },
    heading: 'DINE-IN T4 #42',
    body: ['1x LG CHEESE'],
  },
  {
    name: 'halves',
    order: {
      ...base,
      lines: [
        {
          ...line('LG ½ COMBO / ½ CHEESE'),
          kitchen: {
            name: 'LG ½ COMBO / ½ CHEESE',
            modifiers: [
              { label: 'PEPPERONI', portion: 'RIGHT', action: 'ADD' },
              { label: 'NO ONION', portion: 'LEFT', action: 'REMOVE' },
            ],
          },
        },
      ],
    },
    body: ['1x LG 1/2 COMBO / 1/2 CHEESE', '  LEFT: NO ONION', '  RIGHT: PEPPERONI'],
  },
  {
    name: 'thirds',
    order: {
      ...base,
      lines: [
        {
          ...line(),
          kitchen: {
            name: 'LG THIRDS',
            modifiers: [
              { label: 'HAM', portion: 'T1', action: 'ADD' },
              { label: 'OLIVE', portion: 'T2', action: 'ADD' },
              { label: 'MUSHROOM', portion: 'T3', action: 'ADD' },
            ],
          },
        },
      ],
    },
    body: ['1x LG THIRDS', '  THIRD 1: HAM', '  THIRD 2: OLIVE', '  THIRD 3: MUSHROOM'],
  },
  {
    name: 'quarters',
    order: {
      ...base,
      lines: [
        {
          ...line(),
          kitchen: {
            name: 'LG QUARTERS',
            modifiers: [
              { label: 'HAM', portion: 'Q1', action: 'ADD' },
              { label: 'OLIVE', portion: 'Q2', action: 'ADD' },
              { label: 'MUSHROOM', portion: 'Q3', action: 'ADD' },
              { label: 'PEPPERONI', portion: 'Q4', action: 'ADD' },
            ],
          },
        },
      ],
    },
    body: [
      '1x LG QUARTERS',
      '  QUARTER 1: HAM',
      '  QUARTER 2: OLIVE',
      '  QUARTER 3: MUSHROOM',
      '  QUARTER 4: PEPPERONI',
    ],
  },
  {
    name: 'removal and allergy',
    order: {
      ...base,
      lines: [
        {
          ...line(),
          kitchen: {
            name: 'LG CHEESE',
            modifiers: [{ label: 'NO ONION', portion: 'WHOLE', action: 'REMOVE' }],
            note: 'ALLERGY: NUTS',
          },
        },
      ],
    },
    body: ['1x LG CHEESE', '  NO ONION', '  NOTE: ALLERGY: NUTS'],
  },
  {
    name: 'actions preserve hub labels',
    order: {
      ...base,
      lines: [
        {
          ...line(),
          kitchen: {
            name: 'LG CHEESE',
            modifiers: [
              { label: 'LIGHT CHEESE', portion: 'WHOLE', action: 'LIGHT' },
              { label: 'XTRA HAM', portion: 'WHOLE', action: 'EXTRA' },
              { label: 'DOUBLE OLIVE', portion: 'WHOLE', action: 'DOUBLE' },
              { label: 'ON SIDE RANCH', portion: 'WHOLE', action: 'ON_SIDE' },
              { label: 'SUB MUSHROOM', portion: 'WHOLE', action: 'SUBSTITUTE' },
            ],
          },
        },
      ],
    },
    body: [
      '1x LG CHEESE',
      '  LIGHT CHEESE',
      '  XTRA HAM',
      '  DOUBLE OLIVE',
      '  ON SIDE RANCH',
      '  SUB MUSHROOM',
    ],
  },
  {
    name: 'quantity and order note',
    order: {
      ...base,
      lines: [line('BREAD STICKS', 12)],
      fulfillment: { type: 'PICKUP', note: 'Call on arrival' },
    },
    body: ['12x BREAD STICKS', 'ORDER NOTE: Call on arrival'],
  },
  {
    name: 'modified only changed lines',
    order: { ...base, lines: [line('LG CHEESE', 2), { ...line('WINGS'), lineId: 'wings' }] },
    options: { previous: { ...base, lines: [line(), { ...line('WINGS'), lineId: 'wings' }] } },
    banner: '*** MODIFIED ***',
    body: ['REMOVE 1x LG CHEESE', 'ADD 2x LG CHEESE'],
  },
  {
    name: 'removed line',
    order: { ...base, lines: [] },
    options: { previous: base },
    banner: '*** MODIFIED ***',
    body: ['REMOVE 1x LG CHEESE'],
  },
  {
    name: 'reprint',
    order: base,
    options: { reprintReason: 'Paper damaged' },
    banner: '** REPRINT **',
    body: ['REASON: Paper damaged', '1x LG CHEESE'],
  },
  {
    name: '42 column overflow',
    order: { ...base, lines: [line('VERY LONG PIZZA NAME WITH PEPPERONI AND EXTRA MUSHROOMS')] },
    options: { columns: 42 },
    body: ['1x VERY LONG PIZZA NAME WITH PEPPERONI AND', 'EXTRA MUSHROOMS'],
  },
  {
    name: 'ASCII and command sanitization',
    order: { ...base, lines: [line('Café “special” — ½ cheese\n\u001b@')] },
    body: ['1x Cafe "special" - 1/2 cheese @'],
  },
  {
    // Owner, 2026-11-24: free items are named on the driver's receipt only. The hub's
    // list may still be on the order; the kitchen ticket does not print it.
    name: 'complimentary from hub',
    order: {
      ...base,
      complimentary: [
        { ruleId: 'ranch', label: 'RANCH', quantity: 3, declined: false },
        { ruleId: 'declined', label: 'RANCH', quantity: 0, declined: true },
      ],
    },
    body: ['1x LG CHEESE'],
  },
];

describe('kitchen ticket layouts', () => {
  it('emphasizes the full shop-local scheduled date and time across daylight saving', () => {
    const doc = kitchenTicket(
      { ...base, fulfillment: { type: 'PICKUP', scheduledAt: '2030-03-10T10:30:00Z' } },
      { ...options, timeZone: 'America/Los_Angeles' },
    );
    expect(doc.lines.find((l) => l.text.includes('SCHEDULED'))).toMatchObject({
      text: 'SCHEDULED 2030-03-10 03:30',
      bold: true,
      invert: true,
    });
    expect(textPreview(doc)).toMatchSnapshot();
  });
  it('does not render monetary fields or mutate the supplied hub snapshot', () => {
    const order = { ...base, totalCents: 3763, lines: [{ ...line(), unitCents: 3429 }] };
    const original = JSON.stringify(order);
    expect(textPreview(kitchenTicket(order, options))).not.toMatch(/3763|3429|37\.63|34\.29|\$/);
    expect(JSON.stringify(order)).toBe(original);
  });
  for (const c of cases)
    it(c.name, () => {
      const doc = kitchenTicket(c.order, { ...options, ...c.options });
      const expected = [
        ...(c.banner ? [c.banner] : []),
        c.heading ?? 'PICKUP #42',
        'MAKE LINE',
        'SENT 18:05',
        ...c.body,
      ].join('\n');
      expect(textPreview(doc)).toBe(expected);
      expect(textPreview(doc)).toMatchSnapshot();
      expect(doc.lines.every((l) => l.text.length * l.scale <= doc.columns)).toBe(true);
      expect(doc.feedLines).toBe(4);
      expect(doc.cut).toBe('partial');
    });
  it('marks headings, items, removals and notes for the encoder', () => {
    const doc = kitchenTicket(cases[6]!.order, options);
    expect(doc.lines[0]).toMatchObject({ scale: 2, bold: true });
    expect(doc.lines.find((l) => l.text === '1x LG CHEESE')).toMatchObject({ bold: true });
    expect(doc.lines.find((l) => l.text.includes('NO ONION'))).toMatchObject({
      bold: true,
      invert: true,
    });
    expect(doc.lines.find((l) => l.text.includes('ALLERGY'))).toMatchObject({
      bold: true,
      invert: true,
    });
  });
  it('keeps all characters within scaled width and rejects invalid configuration', () => {
    const doc = kitchenTicket(
      { ...base, fulfillment: { type: 'DINE_IN', tableNumber: 'ABCDEFGHIJKLMNOP' } },
      { ...options, columns: 16 },
    );
    expect(doc.lines.every((l) => l.text.length * l.scale <= 16)).toBe(true);
    for (const columns of [0, 15, 48.5, 97])
      expect(() => kitchenTicket(base, { ...options, columns })).toThrow();
    expect(() => kitchenTicket(base, { ...options, reprintReason: ' ' })).toThrow();
    expect(() => kitchenTicket({ ...base, lines: [line('X', 0)] }, options)).toThrow();
  });
  it('suppresses unchanged instructions and shows note removals, nothing about free items', () => {
    const previous = {
      ...base,
      fulfillment: { type: 'PICKUP' as const, note: 'ALLERGY: nuts' },
      complimentary: [{ ruleId: 'ranch', label: 'RANCH', quantity: 1, declined: false }],
    };
    const doc = kitchenTicket(base, { ...options, previous });
    expect(textPreview(doc)).not.toContain('1x LG CHEESE');
    expect(textPreview(doc)).toContain('REMOVE ORDER NOTE: ALLERGY: nuts');
    // Owner, 2026-11-24: a free item that went away is not kitchen news.
    expect(textPreview(doc)).not.toMatch(/RANCH|FREE/);
    expect(textPreview(kitchenTicket(base, { ...options, cancelled: true }))).toContain(
      '*** CANCELLED ***',
    );
  });
});
