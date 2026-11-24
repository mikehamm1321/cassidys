import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MenuIdSchema, type MenuDocument } from '@cassidys/contracts';
import { IdHistory, freshId } from '../src/model/document';
import { ID_FIELD_BLOCKED } from '../src/components/fields';
import { ID_USED_BEFORE } from '../src/components/sections/ItemsSection';
import { FakeHub } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp } from './render';

/**
 * Audit A9-02 (editor side): kitchen recipe amounts and the ProfitPlus export are keyed by
 * item id, so an id on the live menu never changes and a new row never gets an id used before.
 */
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

function one<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing fixture entry');
  return value;
}

/** Live: the small menu, plus `old_special` and `new_item` (both since removed from the draft). */
function live(): MenuDocument {
  const d = smallMenu();
  const sticks = one(d.items[1]);
  d.items.push({ ...sticks, id: 'old_special', name: 'Old special' });
  d.items.push({ ...sticks, id: 'new_item', name: 'Calzone' });
  // The pizza once had a size made by "Add size", since removed.
  one(d.items[0]).variants.push({
    id: 'size',
    sizeKey: 'size',
    name: 'Party',
    priceCents: 2500,
    sortOrder: 3,
    allowsSections: true,
  });
  return d;
}

/** Draft: the small menu plus Garlic knots, never published. */
function draft(): MenuDocument {
  const d = smallMenu();
  d.items.push({ ...one(d.items[1]), id: 'garlic_knots', name: 'Garlic knots' });
  return d;
}

describe('freshId', () => {
  it('uses the plain slug when it is free, else adds a short random suffix', () => {
    expect(freshId('Garlic Knots', [])).toBe('garlic_knots');
    expect(freshId('new item', ['new_item'], { random: () => 'k3x9' })).toBe('new_item_k3x9');
    const rolls = ['aaaa', 'b2c3'];
    expect(freshId('size', ['size', 'size_aaaa'], { random: () => one(rolls.shift()) })).toBe(
      'size_b2c3',
    );
    expect(freshId('new item', [], { plainAllowed: false, random: () => 'zz99' })).toBe(
      'new_item_zz99',
    );
  });

  it('makes readable ids the menu accepts, never one in the taken list', () => {
    const taken = new Set(['new_item']);
    for (let n = 0; n < 200; n += 1) {
      const id = freshId('new item', taken);
      expect(id).toMatch(/^new_item_[a-z0-9]{4}$/);
      expect(taken.has(id)).toBe(false);
      taken.add(id);
    }
    const long = freshId('x'.repeat(80), ['x'.repeat(58)]);
    expect(MenuIdSchema.safeParse(long).success).toBe(true);
    expect(MenuIdSchema.safeParse(freshId('12 Inch!', ['inch'])).success).toBe(true);
  });
});

describe('IdHistory', () => {
  it('fixes live ids, remembers saved ones, and holds everything until the live menu is known', () => {
    const ids = new IdHistory(live(), draft());
    expect(ids.itemFixed('pizza_cheese')).toBe(true);
    expect(ids.itemFixed('garlic_knots')).toBe(false);
    expect(ids.sizeFixed('pizza_cheese', 'large')).toBe(true);
    expect(ids.sizeFixed('garlic_knots', 'regular')).toBe(false);
    expect(ids.itemIdsUsed().has('garlic_knots')).toBe(true);
    expect(ids.itemIdsLive().has('garlic_knots')).toBe(false);
    expect(ids.itemIdsLive().has('old_special')).toBe(true);
    const loading = new IdHistory(undefined, draft(), true);
    expect(loading.itemFixed('garlic_knots')).toBe(true);
    expect(loading.sizeFixed('garlic_knots', 'regular')).toBe(true);
  });
});

async function openItems(): Promise<FakeHub> {
  const hub = new FakeHub()
    .withDraft(draft(), 3)
    .withPublished(live(), 2)
    .on('PUT', '/v1/admin/menu/draft', {
      status: 200,
      body: { revision: 4, updatedAt: '2026-11-19T11:00:00.000Z' },
    });
  hub.install();
  renderApp();
  fireEvent.click(await screen.findByRole('button', { name: /^Items & sizes/ }));
  await screen.findByText('Editing draft revision 3');
  return hub;
}

async function openRow(index: number, name: RegExp): Promise<HTMLElement> {
  const row = await screen.findByTestId(`row-items-${index}`);
  fireEvent.click(within(row).getByRole('button', { name }));
  return row;
}

const input = (row: HTMLElement, label: string | RegExp) =>
  within(row).getByLabelText<HTMLInputElement>(label);

const savedDocument = (hub: FakeHub): MenuDocument =>
  (hub.callsTo('PUT', '/v1/admin/menu/draft')[0]?.body as { document: MenuDocument }).document;

describe('item and size ids in the editor', () => {
  it('a live item keeps its id and size keys; a new item’s stay editable', async () => {
    await openItems();
    const pizza = await openRow(0, /^Build Your Own Pizza/);
    await waitFor(() => {
      expect(input(pizza, 'Id').readOnly).toBe(true);
    });
    expect(input(pizza, 'Build Your Own Pizza size 1 key').readOnly).toBe(true);
    expect(input(pizza, 'Build Your Own Pizza size 2 key').readOnly).toBe(true);
    expect(within(pizza).getByText(/^On the live menu, so it cannot change/)).toBeTruthy();
    const knots = await openRow(2, /^Garlic knots/);
    expect(input(knots, 'Id').readOnly).toBe(false);
    expect(input(knots, 'Garlic knots size 1 key').readOnly).toBe(false);
  });

  it('refuses an id used before, and Save waits until it is fixed', async () => {
    const hub = await openItems();
    const knots = await openRow(2, /^Garlic knots/);
    await waitFor(() => {
      expect(input(knots, 'Id').readOnly).toBe(false);
    });
    fireEvent.change(input(knots, 'Name'), { target: { value: 'Garlic knots (6)' } });
    const id = input(knots, 'Id');
    // A live id removed from the draft, then another row's id.
    for (const taken of ['old_special', 'breadsticks']) {
      fireEvent.change(id, { target: { value: taken } });
      expect(id.value).toBe(taken);
      expect(id.getAttribute('aria-invalid')).toBe('true');
      expect(within(knots).getByText(ID_USED_BEFORE)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
      expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(0);
      expect(await screen.findByText(ID_FIELD_BLOCKED)).toBeTruthy();
    }
    fireEvent.change(id, { target: { value: 'garlic_knots_6' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(1);
    });
    expect(savedDocument(hub).items.map((it) => it.id)).toEqual([
      'pizza_cheese',
      'breadsticks',
      'garlic_knots_6',
    ]);
  });

  it('"Add item" never hands out new_item again', async () => {
    await openItems();
    fireEvent.click(await screen.findByRole('button', { name: '+ Add item' }));
    const row = await screen.findByTestId('row-items-3');
    const id = input(row, 'Id').value;
    expect(id).toMatch(/^new_item_[a-z0-9]{4}$/);
    expect(input(row, 'Id').readOnly).toBe(false);
  });

  it('"Add size" skips a size id the item had live; a new size id follows its key when free', async () => {
    const hub = await openItems();
    const pizza = await openRow(0, /^Build Your Own Pizza/);
    fireEvent.click(within(pizza).getByRole('button', { name: '+ Add size' }));
    const key = input(pizza, 'Build Your Own Pizza size 3 key');
    expect(key.value).toMatch(/^size_[a-z0-9]{4}$/);
    expect(key.readOnly).toBe(false);
    const made = key.value;
    // Another size's key: the id stays as it was (two sizes cannot share an id).
    fireEvent.change(key, { target: { value: 'small' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', '/v1/admin/menu/draft').length).toBeGreaterThan(0);
    });
    const first = one(savedDocument(hub).items[0]).variants[2];
    expect(first).toMatchObject({ id: made, sizeKey: 'small' });
  });

  it('a new size typed "family" gets the id family', async () => {
    const hub = await openItems();
    const pizza = await openRow(0, /^Build Your Own Pizza/);
    fireEvent.click(within(pizza).getByRole('button', { name: '+ Add size' }));
    const key = input(pizza, 'Build Your Own Pizza size 3 key');
    fireEvent.change(key, { target: { value: 'family' } });
    expect(key.readOnly).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(1);
    });
    expect(one(savedDocument(hub).items[0]).variants[2]).toMatchObject({
      id: 'family',
      sizeKey: 'family',
    });
  });
});
