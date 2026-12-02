import { describe, expect, it } from 'vitest';
import {
  EnqueueCustomerMessageSchema,
  type CustomerMessageContent,
  type CustomerMessageShop,
} from '@cassidys/contracts';
import {
  customerMessageBackoffMs,
  isUsE164,
  renderCustomerMessage,
  safeMessageErrorCode,
  safeProviderMessageId,
} from '../src/messages/index';

/** M8-T07 order texts: exact words, length, retry schedule and the safe-to-store helpers. */
const shop: CustomerMessageShop = { name: "Cassidy's Pizza", phone: '+18315550100' };

describe('customer message templates (M8-T07)', () => {
  const cases: [CustomerMessageContent, string][] = [
    [
      { kind: 'ACCEPTED_PICKUP', displayNumber: 41, totalCents: 1842, paid: false },
      "Cassidy's Pizza: order #41 is in. Pay $18.42 at pickup.",
    ],
    [
      { kind: 'ACCEPTED_PICKUP', displayNumber: 41, totalCents: 1842, paid: true },
      "Cassidy's Pizza: order #41 is in. Paid $18.42, thank you.",
    ],
    [
      { kind: 'ACCEPTED_DELIVERY', displayNumber: 7, totalCents: 2305, paid: false },
      "Cassidy's Pizza: order #7 is in. Pay $23.05 to the driver.",
    ],
    [
      { kind: 'ACCEPTED_DELIVERY', displayNumber: null, totalCents: 900, paid: false },
      "Cassidy's Pizza: your order is in. Pay $9.00 to the driver.",
    ],
    [
      {
        kind: 'ACCEPTED_LATER',
        displayNumber: 12,
        totalCents: 3150,
        paid: false,
        fulfillment: 'PICKUP',
        readyAt: '2026-11-14T02:30:00.000Z',
        timeZone: 'America/Los_Angeles',
      },
      "Cassidy's Pizza: order #12 is in for Fri 6:30 PM. Pay $31.50 at pickup.",
    ],
    [
      {
        kind: 'ACCEPTED_LATER',
        displayNumber: 12,
        totalCents: 5,
        paid: false,
        fulfillment: 'DELIVERY',
        readyAt: '2026-11-14T19:05:00.000Z',
        timeZone: 'America/Los_Angeles',
      },
      "Cassidy's Pizza: order #12 is in for Sat 11:05 AM. Pay $0.05 to the driver.",
    ],
    [
      { kind: 'NOT_TAKEN' },
      "Cassidy's Pizza: sorry, we could not take your order. Please call (831) 555-0100.",
    ],
  ];

  it.each(cases)('%o reads exactly', (content, text) => {
    const body = renderCustomerMessage(shop, content);
    expect(body).toBe(text);
    expect(body.length).toBe(text.length);
    expect(body.length).toBeLessThanOrEqual(160);
    // Plain characters only: one curly quote or narrow space reprices a text.
    expect(body).toMatch(/^[\x20-\x7e]+$/);
  });

  it('with no shop phone, asks them to call the shop', () => {
    expect(renderCustomerMessage({ ...shop, phone: null }, { kind: 'NOT_TAKEN' })).toBe(
      "Cassidy's Pizza: sorry, we could not take your order. Please call the shop.",
    );
    expect(renderCustomerMessage({ ...shop, phone: '831-555-0100' }, { kind: 'NOT_TAKEN' })).toBe(
      "Cassidy's Pizza: sorry, we could not take your order. Please call 831-555-0100.",
    );
  });

  it('the longest allowed inputs still fit in 160 characters', () => {
    const longShop = { name: 'W'.repeat(40), phone: '+1 (831) 555-01009' };
    const longest: CustomerMessageContent[] = [
      { kind: 'ACCEPTED_PICKUP', displayNumber: 99_999, totalCents: 99_999_999, paid: false },
      { kind: 'ACCEPTED_DELIVERY', displayNumber: 99_999, totalCents: 99_999_999, paid: false },
      {
        kind: 'ACCEPTED_LATER',
        displayNumber: 99_999,
        totalCents: 99_999_999,
        paid: false,
        fulfillment: 'DELIVERY',
        readyAt: '2026-11-11T20:59:00.000Z',
        timeZone: 'America/Los_Angeles',
      },
      { kind: 'NOT_TAKEN' },
    ];
    for (const content of longest)
      expect(renderCustomerMessage(longShop, content).length).toBeLessThanOrEqual(160);
  });

  it('the input carries nothing about the customer but the number', () => {
    const parsed = EnqueueCustomerMessageSchema.safeParse({
      locationId: '01a1b761-c380-7000-8000-000000000001',
      orderId: '01a1b761-c380-7000-8000-000000000002',
      optIn: true,
      phone: '+18315550147',
      shop,
      content: {
        kind: 'ACCEPTED_PICKUP',
        displayNumber: 1,
        totalCents: 1,
        paid: false,
        name: 'Zed',
      },
    });
    expect(parsed.success).toBe(false);
    // A shop name with a character outside plain ASCII is refused.
    expect(
      EnqueueCustomerMessageSchema.shape.shop.safeParse({ name: 'Cassidy’s', phone: null }).success,
    ).toBe(false);
  });
});

describe('customer message helpers (M8-T07)', () => {
  it('only US numbers in E.164', () => {
    expect(isUsE164('+18315550147')).toBe(true);
    for (const bad of [
      '8315550147',
      '+1831555014',
      '+441632960961',
      '+10315550147',
      ' +18315550147',
    ])
      expect(isUsE164(bad)).toBe(false);
  });

  it('backs off 5 s, 15 s, 45 s, then every minute', () => {
    expect([1, 2, 3, 4, 5, 20].map(customerMessageBackoffMs)).toEqual([
      5_000, 15_000, 45_000, 60_000, 60_000, 60_000,
    ]);
  });

  it('keeps a provider code only when it is a plain code', () => {
    expect(safeMessageErrorCode('CARRIER_REJECTED')).toBe('CARRIER_REJECTED');
    expect(safeMessageErrorCode('Unreachable +18315550147')).toBe('PROVIDER_ERROR');
    expect(safeMessageErrorCode(undefined)).toBe('PROVIDER_ERROR');
    expect(safeProviderMessageId('SM123abc')).toBe('SM123abc');
    expect(safeProviderMessageId('to +1 831 555')).toBeNull();
  });
});
