import { describe, expect, it } from 'vitest';
import type { Cart } from '@cassidys/contracts';
import { cartEvents, withLineIds } from '../src/orders/ai-diff';

const line = (lineId: string | undefined, itemId: string, quantity = 1) => ({
  ...(lineId === undefined ? {} : { lineId }),
  itemId,
  variantId: 'regular',
  quantity,
  modifiers: [],
});
const cart = (lines: ReturnType<typeof line>[], declined: string[] = []): Cart => ({
  lines,
  couponCodes: [],
  declinedComplimentary: declined,
});

describe('AI cart revisions as order events (M7-T03b2)', () => {
  it('gives every line a hub id, keeping the agent ids it already has', () => {
    expect(
      withLineIds([line(undefined, 'a'), line('ai-1', 'b'), line(undefined, 'c')], new Set()).map(
        (l) => l.lineId,
      ),
    ).toEqual(['ai-2', 'ai-1', 'ai-3']);
    expect(
      withLineIds([line(undefined, 'a')], new Set(['ai-1', 'ai-2'])).map((l) => l.lineId),
    ).toEqual(['ai-3']);
  });

  it('voids what is gone, changes what changed, adds what is new and leaves the rest', () => {
    const before = cart([line('ai-1', 'pizza'), line('ai-2', 'soda'), line('ai-3', 'wings')]);
    const after = [line('ai-1', 'pizza'), line('ai-2', 'soda', 2), line(undefined, 'salad')];
    const events = cartEvents(before, { lines: after, declinedComplimentary: ['ranch'] });
    expect(events.map((e) => e.type)).toEqual([
      'LineVoided',
      'LineChanged',
      'LineAdded',
      'ComplimentaryChanged',
    ]);
    expect(events[0]).toMatchObject({ type: 'LineVoided', lineId: 'ai-3' });
    expect(events[1]).toMatchObject({ type: 'LineChanged', lineId: 'ai-2', line: { quantity: 2 } });
    expect(events[2]).toMatchObject({
      type: 'LineAdded',
      line: { lineId: 'ai-4', itemId: 'salad' },
    });
    expect(events[3]).toEqual({ type: 'ComplimentaryChanged', ruleId: 'ranch', declined: true });
  });

  it('answers no events for the same cart, and restores a complimentary item', () => {
    const before = cart([line('ai-1', 'pizza')], ['ranch']);
    expect(
      cartEvents(before, { lines: [line('ai-1', 'pizza')], declinedComplimentary: ['ranch'] }),
    ).toEqual([]);
    expect(
      cartEvents(before, { lines: [line('ai-1', 'pizza')], declinedComplimentary: [] }),
    ).toEqual([{ type: 'ComplimentaryChanged', ruleId: 'ranch', declined: false }]);
  });

  it('refuses one line id used twice', () => {
    expect(() =>
      cartEvents(cart([line('ai-1', 'pizza')]), {
        lines: [line('ai-1', 'pizza'), line('ai-1', 'soda')],
        declinedComplimentary: [],
      }),
    ).toThrow(/twice/);
  });
});
