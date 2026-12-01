import { describe, expect, it } from 'vitest';
import type { MenuDocument } from '@cassidys/contracts';
import { groupSizeOf } from '../src/reports/group-sizes';

/** RPT-S1: the size a line is listed under inside its menu group (pure, no database). */
describe('menu group sizes', () => {
  const variant = (id: string, sizeKey: string, name: string) => ({ id, sizeKey, name });
  const items = [
    { id: 'pizza_a', kind: 'PIZZA', name: 'A', variants: [variant('large', 'large', 'Large')] },
    // Another pizza whose Large has its own id: a size id is unique only within its item.
    { id: 'pizza_b', kind: 'PIZZA', name: 'B', variants: [variant('lg', 'large', 'Large')] },
    {
      id: 'twists',
      kind: 'STANDARD',
      name: 'Garlic Twists',
      variants: [variant('small', 'small', 'Small'), variant('large', 'large', 'Large')],
    },
    {
      id: 'sticks',
      kind: 'STANDARD',
      name: 'Bread Sticks',
      variants: [variant('regular', 'regular', 'Regular')],
    },
  ] as unknown as MenuDocument['items'];
  const line = (itemId: string, variantId: string, variantName: string) => ({
    itemId,
    itemName: `${itemId} on the order`,
    variantId,
    variantName,
  });

  it('puts every Large pizza in one row by the shared size key, Pan apart', () => {
    expect(groupSizeOf(items, line('pizza_a', 'large', 'Large'), false)).toEqual({
      key: 'size:large',
      name: 'Large',
    });
    expect(groupSizeOf(items, line('pizza_b', 'lg', 'Large'), false)).toEqual({
      key: 'size:large',
      name: 'Large',
    });
    expect(groupSizeOf(items, line('pizza_b', 'lg', 'Large'), true)).toEqual({
      key: 'size:large:pan',
      name: 'Large Pan',
    });
  });

  it('lists anything else by its item, with the size only when it has several', () => {
    expect(groupSizeOf(items, line('twists', 'large', 'Large'), false)).toEqual({
      key: 'item:twists:large',
      name: 'Garlic Twists (Large)',
    });
    expect(groupSizeOf(items, line('sticks', 'regular', 'Regular'), false)).toEqual({
      key: 'item:sticks',
      name: 'Bread Sticks',
    });
    // An item no longer on the menu: the line's own name and size id.
    expect(groupSizeOf(items, line('gone', 'regular', 'Regular'), false)).toEqual({
      key: 'item:gone',
      name: 'gone on the order',
    });
  });
});
