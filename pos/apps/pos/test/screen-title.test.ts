import { describe, expect, it } from 'vitest';
import type { LocalOrder } from '../src/outbox/types';
import { screenTitle } from '../src/shell/screens';
import { formatAddOn, formatCents } from '../src/builder/format';

const order = (snapshot: unknown, queued = 0) =>
  ({ kind: 'order', order: { snapshot, queued } }) as unknown as Parameters<
    typeof screenTitle
  >[0] & {
    order: LocalOrder;
  };

describe('header titles fit beside the status lights', () => {
  it('says Orders on the board, whose page heading says Open orders', () => {
    expect(screenTitle({ kind: 'board' })).toBe('Orders');
  });

  it('says New order, with no filler, when the order has no number yet', () => {
    expect(screenTitle(order(undefined))).toBe('New order');
    expect(screenTitle(order({ displayNumber: null, fulfillmentStatus: 'DRAFT' }))).toBe(
      'New order',
    );
    expect(screenTitle(order(undefined, 2))).toBe('New order · waiting for hub');
  });

  it('keeps the number and the status once the order has a number', () => {
    expect(screenTitle(order({ displayNumber: 12, fulfillmentStatus: 'IN_PRODUCTION' }))).toBe(
      'Order #12 · in production',
    );
  });
});

describe('builder money', () => {
  it('uses the shared formatter and keeps the +$ style for add-ons', () => {
    expect(formatCents(0)).toBe('$0.00');
    expect(formatCents(1999)).toBe('$19.99');
    expect(formatCents(-370)).toBe('-$3.70');
    expect(formatAddOn(370)).toBe('+$3.70');
    expect(formatAddOn(0)).toBe('');
  });
});
