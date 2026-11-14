import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { cassidysMenu } from '@cassidys/testing';
import { pictureFor, type PictureHint } from '../src/icons/FoodPictures';
import { ITEM_PHOTOS, MODIFIER_PHOTOS, PHOTO_FILES, photoFor } from '../src/pictures';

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

// Wave 17 (w58): real photos by menu id, the drawing as the fallback.
const photoOf = (name: string, hint: PictureHint, id: string) =>
  render(<>{pictureFor(name, hint, id)}</>).container;
const itemHint = (kind: string): PictureHint => (kind === 'PIZZA' ? 'specialty' : 'item');
const modifierHint = (countsAsTopping: boolean): PictureHint =>
  countsAsTopping ? 'topping' : 'option';

describe('food photos (wave 17)', () => {
  it('decides a picture for every item and modifier id in the menu', () => {
    for (const item of menu.items) {
      expect(Object.hasOwn(ITEM_PHOTOS, item.id), `item ${item.id}`).toBe(true);
      const el = photoOf(item.name, itemHint(item.kind), item.id);
      expect(el.querySelector('img, svg'), `item ${item.id}`).not.toBeNull();
    }
    for (const m of menu.modifiers) {
      expect(Object.hasOwn(MODIFIER_PHOTOS, m.id), `modifier ${m.id}`).toBe(true);
      const el = photoOf(m.name, modifierHint(m.countsAsTopping), m.id);
      expect(el.querySelector('img, svg'), `modifier ${m.id}`).not.toBeNull();
    }
  });

  it('shows the photo, not the drawing, for every id that has one', () => {
    const cases = [
      ...menu.items.map((i) => ({
        id: i.id,
        name: i.name,
        hint: itemHint(i.kind),
        key: ITEM_PHOTOS[i.id],
      })),
      ...menu.modifiers.map((m) => ({
        id: m.id,
        name: m.name,
        hint: modifierHint(m.countsAsTopping),
        key: MODIFIER_PHOTOS[m.id],
      })),
    ];
    let photos = 0;
    for (const { id, name, hint, key } of cases) {
      const el = photoOf(name, hint, id);
      if (key === null || key === undefined) {
        expect(el.querySelector('img'), id).toBeNull();
        continue;
      }
      photos += 1;
      const img = el.querySelector('img');
      expect(img, id).not.toBeNull();
      expect(el.querySelector('svg'), id).toBeNull();
      expect(img?.getAttribute('src'), id).toBe(PHOTO_FILES[key]?.src);
      expect(img?.getAttribute('alt')).toBe('');
      expect(img?.getAttribute('width')).toBe('256');
      expect(img?.getAttribute('height')).toBe('256');
      expect(img?.getAttribute('loading')).toBe('eager');
      expect(img?.getAttribute('draggable')).toBe('false');
    }
    expect(photos).toBeGreaterThan(70);
    // The owner's asks: his own pizza photos, real garlic twists, the soda brands' logos.
    expect(ITEM_PHOTOS['garlic_twists']).toBe('site-garlic-twists');
    expect(ITEM_PHOTOS['pizza_combination']).toBe('site-combination');
    expect(ITEM_PHOTOS['pizza_hawaiian']).toBe('owner-hawaiian');
    for (const soda of ['coke', 'diet_coke', 'sprite'])
      expect(PHOTO_FILES[MODIFIER_PHOTOS[soda] ?? '']?.kind, soda).toBe('logo');
  });

  it('points every map entry at a file that exists', () => {
    for (const key of [...Object.values(ITEM_PHOTOS), ...Object.values(MODIFIER_PHOTOS)])
      if (key !== null) expect(PHOTO_FILES[key], key).toBeDefined();
  });

  it('marks No and Extra on top of the photo', () => {
    expect(
      photoOf('No sauce', 'option', 'no_sauce').querySelector('.food-photo-none'),
    ).not.toBeNull();
    expect(
      photoOf('Extra cheese', 'option', 'extra_cheese').querySelector('.food-photo-extra'),
    ).not.toBeNull();
    expect(
      photoOf('Pepperoni', 'topping', 'pepperoni').querySelector(
        '.food-photo-none, .food-photo-extra',
      ),
    ).toBeNull();
  });

  it('finds a photo by name for a renamed or new entry, and draws one for an unknown name', () => {
    expect(photoFor('modifier', 'pepperoni_2', 'Pepperoni (thin)')?.key).toBe('pepperoni');
    expect(photoFor('modifier', 'xtra_jal', 'Extra Jalapeños')?.key).toBe('jalapeno');
    expect(photoFor('item', 'twists_family', 'Garlic Twists, family')?.key).toBe(
      'site-garlic-twists',
    );
    expect(photoFor('item', 'mystery', UNKNOWN)).toBeUndefined();
    for (const hint of hints) {
      const el = photoOf(UNKNOWN, hint, 'not_a_menu_id');
      expect(el.querySelector('img'), hint).toBeNull();
      expect(el.querySelector('svg'), hint).not.toBeNull();
    }
    // Sizes and the category tabs keep their drawings even with an id.
    expect(photoOf('Large', 'size', 'large').querySelector('svg')).not.toBeNull();
    expect(photoOf('Pizza', 'group', 'pizza').querySelector('img')).toBeNull();
  });

  // Wave 18 (owner, 2026-11-14): "Barq's root beer, Fanta orange", and the sandwich meats.
  it("shows the Barq's and Fanta wordmarks for root beer and orange", () => {
    expect(MODIFIER_PHOTOS['root_beer']).toBe('logo-barqs');
    expect(MODIFIER_PHOTOS['orange']).toBe('logo-fanta');
    for (const soda of ['root_beer', 'orange'])
      expect(PHOTO_FILES[MODIFIER_PHOTOS[soda] ?? '']?.kind, soda).toBe('logo');
    expect(photoFor('modifier', 'barqs_2l', "Barq's Root Beer")?.key).toBe('logo-barqs');
    expect(photoFor('modifier', 'fanta_2l', 'Fanta Orange')?.key).toBe('logo-fanta');
    // A root beer or orange the owner adds with no brand keeps the plain glass.
    expect(photoFor('modifier', 'rb_new', 'Root Beer (diet)')?.key).toBe('root-beer');
  });

  it('gives every sandwich meat add-on a photo with the green plus of an Extra tile', () => {
    const addOns = menu.modifiers.filter((m) => m.id.startsWith('sw_add_'));
    expect(addOns.map((m) => m.id)).toEqual([
      'sw_add_pastrami',
      'sw_add_salami',
      'sw_add_ham',
      'sw_add_turkey',
      'sw_add_pepperoni',
    ]);
    const expected: Record<string, string> = {
      sw_add_pastrami: 'pastrami',
      sw_add_salami: 'salami',
      sw_add_ham: 'ham',
      sw_add_turkey: 'turkey',
      sw_add_pepperoni: 'pepperoni',
    };
    for (const m of addOns) {
      expect(MODIFIER_PHOTOS[m.id], m.id).toBe(expected[m.id]);
      const el = photoOf(m.name, modifierHint(m.countsAsTopping), m.id);
      expect(el.querySelector('img')?.getAttribute('src'), m.id).toBe(
        PHOTO_FILES[expected[m.id] ?? '']?.src,
      );
      expect(el.querySelector('.food-photo-extra'), m.id).not.toBeNull();
    }
    // The same meat as a pizza topping has no plus.
    expect(photoOf('Ham', 'topping', 'ham').querySelector('.food-photo-extra')).toBeNull();
    expect(photoFor('modifier', 'sw_add_x', 'Pastrami (thin)')?.key).toBe('pastrami');
    expect(photoFor('modifier', 'sw_add_y', 'Smoked turkey')?.key).toBe('turkey');
  });

  // Wave 19 (owner, 2026-11-14): "The American cheese needs to be a yellow American cheese and
  // needs to list lettuce, tomato, mayo, mustard as automatically included in the sandwich."
  it('shows a yellow American cheese, and a photo for each of what a sandwich comes with', () => {
    expect(PHOTO_FILES['american-cheese']).toBeUndefined();
    for (const id of ['sw_american', 'sw_extra_cheese', 'sw_no_cheese'])
      expect(MODIFIER_PHOTOS[id], id).toBe('american-cheese-slice');
    expect(photoFor('modifier', 'sw_new', 'American cheese (2 slices)')?.key).toBe(
      'american-cheese-slice',
    );
    const expected: Record<string, string> = {
      sw_lettuce: 'lettuce',
      sw_tomato: 'tomatoes',
      sw_mayo: 'mayonnaise',
      sw_mustard: 'mustard',
    };
    const comesWith = menu.modifierGroups.find((g) => g.id === 'sandwich_comes_with');
    expect(comesWith?.modifierIds).toEqual(Object.keys(expected));
    for (const m of menu.modifiers.filter((x) => x.id in expected)) {
      expect(MODIFIER_PHOTOS[m.id], m.id).toBe(expected[m.id]);
      expect(PHOTO_FILES[expected[m.id] ?? '']?.kind, m.id).toBe('photo');
      const el = photoOf(m.name, 'option', m.id);
      expect(el.querySelector('img')?.getAttribute('src'), m.id).toBe(
        PHOTO_FILES[expected[m.id] ?? '']?.src,
      );
      // Included, not an addition: no green plus, no "No" slash.
      expect(el.querySelector('.food-photo-extra'), m.id).toBeNull();
    }
    // A renamed or new one still finds its photo by name.
    expect(photoFor('modifier', 'x1', 'Shredded lettuce')?.key).toBe('lettuce');
    expect(photoFor('modifier', 'x2', 'Light mayo')?.key).toBe('mayonnaise');
    expect(photoFor('modifier', 'x3', 'Yellow mustard')?.key).toBe('mustard');
  });

  it('draws pastrami and turkey as their own meats when there is no photo', () => {
    const fallback = draw(UNKNOWN, 'option');
    const pastrami = draw('Pastrami', 'option');
    const turkey = draw('Turkey', 'option');
    expect(pastrami).not.toBe(fallback);
    expect(turkey).not.toBe(fallback);
    expect(pastrami).not.toBe(turkey);
    expect(pastrami).not.toBe(draw('Ham', 'option'));
    expect(turkey).not.toBe(draw('Ham', 'option'));
  });

  it('keeps the drawing for an id decided as drawn, even when its name has a keyword', () => {
    // "Regular (sauced)" would match "sauce"; the map says the wing style stays drawn.
    expect(photoOf('Regular (sauced)', 'option', 'wings_regular').querySelector('img')).toBeNull();
  });

  it('has a credits line for every picture file, and a file for every credits line', () => {
    const folder = join(__dirname, '../src/pictures/');
    const credits = readFileSync(
      join(__dirname, '../../../docs/design/PICTURE_CREDITS.md'),
      'utf8',
    );
    const pictures = readdirSync(folder).filter((f) => /\.(webp|svg)$/.test(f));
    expect(pictures.length).toBe(Object.keys(PHOTO_FILES).length);
    const rows = credits
      .split(/\r?\n/)
      .filter((line) => /^\| [\w-]+\.(webp|svg) \|/.test(line))
      .map((line) => line.split('|').map((cell) => cell.trim()));
    const credited = new Set(rows.map((cells) => cells[1]));
    for (const file of pictures) expect(credited.has(file), file).toBe(true);
    for (const file of credited)
      expect(pictures.includes(file ?? ''), `${file} in credits`).toBe(true);
    for (const cells of rows) {
      // File, what it shows, source, author, licence: none empty.
      expect(
        cells.slice(1, 6).every((c) => c.length > 0),
        cells[1],
      ).toBe(true);
      expect(cells[5], cells[1]).toMatch(/CC0|CC BY|Public domain|owner/);
    }
  });

  it('keeps every photo small enough for the bundle', () => {
    const folder = join(__dirname, '../src/pictures/');
    let total = 0;
    for (const file of readdirSync(folder).filter((f) => /\.(webp|svg)$/.test(f))) {
      const bytes = readFileSync(folder + file);
      total += bytes.length;
      expect(bytes.length, file).toBeLessThanOrEqual(30 * 1024);
      if (file.endsWith('.svg')) {
        const text = bytes.toString('utf8');
        expect(text, file).not.toMatch(/<script|<foreignObject|\bon\w+=|href="(?!#)/i);
      }
    }
    expect(total).toBeLessThan(2 * 1024 * 1024);
  });
});
