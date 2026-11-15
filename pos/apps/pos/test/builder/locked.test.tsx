import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { CartLine } from '@cassidys/contracts';
import { PizzaBuilder } from '../../src/builder';
import { fakeQuote, item, menu } from './harness';

/**
 * Wave 21: the lunch special's pizza is a build-your-own Personal. The builder, locked to
 * the slot, offers only the Personal and no specialty, so a specialty cannot be chosen.
 */
const seed: CartLine = {
  itemId: 'pizza_cheese',
  variantId: 'personal',
  quantity: 1,
  modifiers: [],
};

function open(locked: boolean) {
  const onDone = vi.fn();
  render(
    <PizzaBuilder
      menu={menu}
      item={item('pizza_cheese')}
      initial={seed}
      quote={fakeQuote().quote}
      onDone={onDone}
      onCancel={vi.fn()}
      embedded
      chooseSizeFirst
      {...(locked ? { lockedTo: { sizeKeys: ['personal'] } } : {})}
    />,
  );
  return within(screen.getByRole('region', { name: 'Pizza builder' }));
}

describe('a builder locked to a lunch special’s slot', () => {
  it('shows no specialty tile and only the Personal sizes', () => {
    const builder = open(true);
    const specialties = within(builder.getByRole('region', { name: 'Specialties' }));
    expect(specialties.queryByRole('button', { name: /Combination/ })).toBeNull();
    expect(specialties.queryByRole('button', { name: /Hawaiian/ })).toBeNull();
    const sizes = builder
      .getAllByRole('button')
      .map((b) => b.textContent)
      .filter((t) => /^(Extra Large|Large|Medium|Small|Personal)/.test(t));
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) expect(size).toMatch(/^Personal/);
    const split = builder.queryByRole('button', { name: /^Split/ });
    if (split !== null) expect(split.hasAttribute('disabled')).toBe(true);
  });

  it('unlocked, the same pizza offers the specialties (the lock is what removes them)', () => {
    const builder = open(false);
    const specialties = within(builder.getByRole('region', { name: 'Specialties' }));
    const combination = specialties.getByRole('button', { name: /Combination/ });
    fireEvent.click(combination);
    expect(combination.getAttribute('aria-pressed')).toBe('true');
  });
});
