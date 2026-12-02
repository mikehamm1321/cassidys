import { expect, it } from 'vitest';
import { longNameClass, longWordClass } from '../../src/builder/longWord';

it('leaves a name of short words at its full size', () => {
  expect(longWordClass('Pepperoni')).toBeUndefined();
  expect(longWordClass('Extra cheese')).toBeUndefined();
  expect(longWordClass('')).toBeUndefined();
});

it('marks a name by its longest word, not by its length', () => {
  expect(longWordClass('Vegetarian Combo')).toBe('pb-word-10');
  expect(longWordClass('Combination')).toBe('pb-word-11');
  expect(longWordClass('Pepperoncini')).toBe('pb-word-11');
  // A hyphen or a slash is a place the line may break.
  expect(longWordClass('Sun-dried tomato')).toBeUndefined();
  expect(longWordClass('All-You-Can-Drink')).toBeUndefined();
  expect(longWordClass('Ham/Pineapple')).toBeUndefined();
});

it('marks an item name too long for two lines of a narrow tile', () => {
  expect(longNameClass('Buffalo Wings, 10 pc')).toBeUndefined();
  expect(longNameClass('All-You-Can-Drink Fountain Soda')).toBe('pos-item-long');
});
