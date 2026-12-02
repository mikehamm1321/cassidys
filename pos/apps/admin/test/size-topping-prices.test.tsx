import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { MenuDocument } from '@cassidys/contracts';
import { sizePriceIssues } from '../src/model/publish-checks';
import { FakeHub } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { getNavItem, renderApp } from './render';

/**
 * Audit A9-03: a size added to a pizza has no topping prices, and the engine then charges each
 * topping's default price ($0.00 at Cassidy's). The editor holds up Publish until they are in.
 */
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

function withFamily(edit?: (d: MenuDocument) => void): MenuDocument {
  const d = smallMenu();
  const pizza = d.items[0];
  if (pizza === undefined) throw new Error('fixture');
  pizza.variants.push({
    id: 'family',
    sizeKey: 'family',
    name: 'Family',
    priceCents: 2800,
    sortOrder: 3,
    allowsSections: true,
  });
  edit?.(d);
  return d;
}

const MESSAGE =
  'Build Your Own Pizza › Family: 2 toppings have no price for this size, so they would ring up at their default price ($0.00 unless set). Enter their prices in the "family" column under Toppings & modifiers.';

describe('sizePriceIssues', () => {
  it('names the item, the size and how many toppings lack a price, and where to enter them', () => {
    expect(sizePriceIssues(withFamily())).toEqual([
      { path: 'items.0.variants.2.sizeKey', message: MESSAGE },
    ]);
  });

  it('is quiet when every topping has the price, or has no size prices at all', () => {
    expect(sizePriceIssues(smallMenu())).toEqual([]);
    const priced = withFamily((d) => {
      for (const m of d.modifiers) m.pricesBySize['family'] = 300;
    });
    expect(sizePriceIssues(priced)).toEqual([]);
    // Priced by its default only (no size prices anywhere): nothing is missing.
    const flat = withFamily((d) => {
      for (const m of d.modifiers) m.pricesBySize = {};
    });
    expect(sizePriceIssues(flat)).toEqual([]);
  });

  it('counts only the missing ones, and skips a topping not offered on that size', () => {
    const one = withFamily((d) => {
      const pep = d.modifiers[0];
      if (pep === undefined) throw new Error('fixture');
      pep.pricesBySize['family'] = 300;
    });
    expect(sizePriceIssues(one)[0]?.message).toMatch(
      /^Build Your Own Pizza › Family: 1 topping has /,
    );
    const largeOnly = withFamily((d) => {
      for (const m of d.modifiers) m.sizeKeys = ['small', 'large'];
    });
    expect(sizePriceIssues(largeOnly)).toEqual([]);
  });

  it('does not look at items without those toppings', () => {
    const sides = smallMenu();
    sides.items[1]?.variants.push({
      id: 'family',
      sizeKey: 'family',
      name: 'Family',
      priceCents: 999,
      sortOrder: 2,
      allowsSections: true,
    });
    expect(sizePriceIssues(sides)).toEqual([]);
  });
});

describe('the editor after "Add size"', () => {
  it('shows the problem on the item and holds up Publish until the prices are in', async () => {
    const hub = new FakeHub()
      .withDraft(smallMenu(), 3)
      .withPublished(smallMenu(), 2)
      .on('PUT', '/v1/admin/menu/draft', {
        status: 200,
        body: { revision: 4, updatedAt: '2026-11-19T11:00:00.000Z' },
      })
      .on('GET', '/v1/admin/menu/versions', { status: 200, body: { versions: [] } });
    hub.install();
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /^Items & sizes/ }));
    const row = await screen.findByTestId('row-items-0');
    fireEvent.click(within(row).getByRole('button', { name: /^Build Your Own Pizza/ }));
    fireEvent.click(within(row).getByRole('button', { name: '+ Add size' }));
    expect(
      await within(row).findByText(
        /^Build Your Own Pizza › New size: 2 toppings have no price for this size/,
      ),
    ).toBeTruthy();

    // The draft can still be saved part way.
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(1);
    });
    await screen.findByText(/Draft saved \(revision 4\)/);
    fireEvent.click(getNavItem('Changes'));
    const publish = await screen.findByRole('button', { name: 'Publish version 3' });
    expect(publish.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('Fix the problems in the editor first.')).toBeTruthy();
    expect(screen.getByText(/2 toppings have no price for this size/)).toBeTruthy();
  });
});
