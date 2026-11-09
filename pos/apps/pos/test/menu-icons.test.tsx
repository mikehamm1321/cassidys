import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { groupIcon, PizzaSizeIcon } from '../src/icons/MenuIcons';

const drawing = (node: ReturnType<typeof groupIcon>) => render(<>{node}</>).container.innerHTML;

describe('menu pictures (UX-4)', () => {
  it('gives each kind of menu group its own picture, and others a covered plate', () => {
    const pizza = drawing(groupIcon('Pizza'));
    expect(drawing(groupIcon('Specialty Pizzas'))).toBe(pizza);
    const pictures = ['Appetizers', 'Salads', 'Sandwiches', 'Beverages', 'Beer', 'Wine'].map(
      (name) => drawing(groupIcon(name)),
    );
    expect(new Set([pizza, ...pictures]).size).toBe(7);
    expect(drawing(groupIcon('Gift cards'))).toBe(drawing(groupIcon('Retail')));
    expect(pictures).not.toContain(drawing(groupIcon('Retail')));
  });

  it('draws a bigger pizza for a bigger size, and a thicker crust for pan', () => {
    const radius = (rank: number, pan = false) =>
      Number(
        render(<PizzaSizeIcon rank={rank} of={5} pan={pan} />)
          .container.querySelector('circle')
          ?.getAttribute('r'),
      );
    expect(radius(0)).toBeLessThan(radius(2));
    expect(radius(2)).toBeLessThan(radius(4));
    const crust = render(<PizzaSizeIcon rank={3} of={5} pan />)
      .container.querySelector('circle')
      ?.getAttribute('stroke-width');
    expect(Number(crust)).toBeGreaterThan(2);
  });
});
