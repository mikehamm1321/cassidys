import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { cassidysMenu } from '@cassidys/testing';
import { pictureFor, type PictureHint } from '../src/icons/FoodPictures';

const draw = (name: string, hint: PictureHint) =>
  render(<>{pictureFor(name, hint)}</>).container.innerHTML;

// Every real name from the dev menu, with the hint the order screen gives it.
const menu = cassidysMenu();
const pizzas = menu.items.filter((item) => item.kind === 'PIZZA');
const seed: Record<PictureHint, string[]> = {
  size: [...new Set(pizzas.flatMap((item) => item.variants.map((v) => v.name)))],
  specialty: pizzas.map((item) => item.name),
  topping: menu.modifiers.filter((m) => m.countsAsTopping).map((m) => m.name),
  option: [...new Set(menu.modifiers.filter((m) => !m.countsAsTopping).map((m) => m.name))],
  item: menu.items.filter((item) => item.kind !== 'PIZZA').map((item) => item.name),
  group: menu.categories.map((c) => c.name),
};
const hints = Object.keys(seed) as PictureHint[];
const UNKNOWN = 'Mystery thing 42';

describe('food pictures (UX-4)', () => {
  it('draws a picture for every name in the seed menu', () => {
    for (const hint of hints) {
      expect(seed[hint].length).toBeGreaterThan(0);
      for (const name of seed[hint]) {
        const svg = render(<>{pictureFor(name, hint)}</>).container.querySelector('svg');
        expect(svg, `${hint}: ${name}`).not.toBeNull();
      }
    }
  });

  it('matches every seed name to its own drawing rather than the fallback', () => {
    for (const hint of ['topping', 'option', 'item', 'group'] as const) {
      const fallback = draw(UNKNOWN, hint);
      for (const name of seed[hint])
        expect(draw(name, hint), `${hint}: ${name}`).not.toBe(fallback);
    }
    const cheese = draw('Cheese Pizza', 'specialty');
    for (const name of seed.specialty.filter((n) => n !== 'Cheese Pizza'))
      expect(draw(name, 'specialty'), name).not.toBe(cheese);
  });

  it('gives distinct ingredients and specialties distinct drawings', () => {
    const toppings = seed.topping.map((name) => draw(name, 'topping'));
    expect(new Set(toppings).size).toBe(seed.topping.length);
    const specialties = seed.specialty.map((name) => draw(name, 'specialty'));
    expect(new Set(specialties).size).toBe(seed.specialty.length);
    const four = ['Pepperoni', 'Mushroom', 'Black Olives', 'Sausage'].map((n) =>
      draw(n, 'topping'),
    );
    expect(new Set(four).size).toBe(4);
  });

  it('matches by keyword, so variants of a name share the ingredient', () => {
    const olives = draw('Black Olives', 'topping');
    expect(draw('Olives', 'topping')).toBe(olives);
    expect(draw('Extra olives', 'topping')).not.toBe(olives);
    // Extra is the same olives plus the green badge.
    expect(draw('Extra olives', 'topping')).toContain(olives.replace(/<\/svg>$/, ''));
    expect(draw('Extra olives', 'topping')).toContain('#2f8f4a');
    expect(draw('Jalapeño', 'topping')).toBe(draw('jalapeno', 'topping'));
  });

  it('draws one pizza for every size, with a pan rim only on pan', () => {
    const large = draw('Large', 'size');
    for (const name of seed.size) expect(draw(name, 'size')).toBe(large);
    expect(draw('Large Pan', 'size')).not.toBe(large);
    expect(draw('Personal Pan', 'size')).toBe(draw('Large Pan', 'size'));
  });

  it('shows sauce and cheese amounts and kinds', () => {
    const options = ['Light sauce', 'Extra sauce', 'No sauce', 'Pesto sauce', 'BBQ sauce'];
    const sauces = options.map((n) => draw(n, 'option'));
    expect(new Set(sauces).size).toBe(options.length);
    expect(draw('No sauce', 'option')).not.toBe(draw('Extra sauce', 'option'));
    expect(draw('Pesto sauce', 'option')).not.toBe(draw('BBQ sauce', 'option'));
    const cheeses = ['Extra cheese', 'Light cheese', 'No cheese'].map((n) => draw(n, 'option'));
    expect(new Set(cheeses).size).toBe(3);
    // "No" draws the thing with a red slash: the slash is the only stroked circle.
    expect(draw('No cheese', 'option')).toContain('stroke="#d0312d"');
    expect(draw('Extra cheese', 'option')).not.toContain('stroke="#d0312d"');
  });

  it("falls back to the hint's picture for an unknown name", () => {
    for (const hint of hints) {
      const fallback = draw(UNKNOWN, hint);
      expect(fallback).toContain('<svg');
      expect(draw('Something else entirely', hint)).toBe(fallback);
    }
    expect(draw(UNKNOWN, 'specialty')).toBe(draw('Cheese Pizza', 'specialty'));
    expect(draw(UNKNOWN, 'topping')).not.toBe(draw(UNKNOWN, 'option'));
    expect(draw(UNKNOWN, 'item')).not.toBe(draw(UNKNOWN, 'group'));
  });

  it('never uses text, ids, gradients or filters', () => {
    for (const hint of hints) {
      for (const name of [...seed[hint], UNKNOWN]) {
        const markup = draw(name, hint);
        expect(markup).not.toContain('<text');
        expect(markup).not.toContain('id=');
        expect(markup).not.toContain('gradient');
        expect(markup).not.toContain('filter');
      }
    }
  });
});
