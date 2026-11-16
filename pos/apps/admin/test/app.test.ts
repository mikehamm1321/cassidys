import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { MenuDocument } from '@cassidys/contracts';
import { envelope, FakeHub } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp, getNavItem } from './render';
import { rowDomId } from '../src/model/issues';

let hub: FakeHub;

beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  // vi.stubGlobal is restored by vitest's `unstubGlobals` only when configured; do it explicitly.
  delete (globalThis as { fetch?: unknown }).fetch;
});

const NO_DRAFT = envelope(404, 'NOT_FOUND', 'Menu draft not found');
const NO_MENU = envelope(
  503,
  'MENU_NOT_PUBLISHED',
  'No menu has been published for this location yet',
);

async function expandRow(testId: string, title: RegExp) {
  const row = await screen.findByTestId(testId);
  fireEvent.click(within(row).getByRole('button', { name: title }));
  return row;
}

async function openSection(name: string) {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }));
}

describe('loading', () => {
  it('edits the draft when the hub has one', async () => {
    const draft = smallMenu();
    draft.items[1]!.name = 'Draft Breadsticks';
    hub.withDraft(draft, 7).withPublished(smallMenu()).install();
    renderApp();
    expect(await screen.findByText('Editing draft revision 7')).toBeTruthy();
    expect(await screen.findByText('Draft Breadsticks')).toBeTruthy();
  });

  it('falls back to the published menu when there is no draft', async () => {
    hub.on('GET', '/v1/admin/menu/draft', NO_DRAFT).withPublished(smallMenu(), 4).install();
    renderApp();
    expect(
      await screen.findByText('Starting from published version 4 (no draft yet)'),
    ).toBeTruthy();
    expect(await screen.findByText('Breadsticks')).toBeTruthy();
  });

  it('starts an empty menu with one tax category when nothing exists yet', async () => {
    hub
      .on('GET', '/v1/admin/menu/draft', NO_DRAFT)
      .on('GET', '/v1/menu', NO_MENU)
      .on('GET', '/v1/health', { status: 200, body: { locationId: 'loc_hub' } })
      .install();
    renderApp();
    expect(await screen.findByText('Starting a new menu (nothing published yet)')).toBeTruthy();
    await openSection('Tax categories');
    expect(await screen.findByText('Prepared food')).toBeTruthy();
    expect(screen.getByText('loc_hub')).toBeTruthy();
    // Items section is empty: the nav shows 0 items.
    const nav = screen.getByRole('navigation', { name: 'Menu sections' });
    expect(within(nav).getByRole('button', { name: /^Items & sizes/ }).textContent).toContain('0');
  });
});

describe('saving', () => {
  it('stores a topping price typed in the grid as exact cents and sends expectedRevision', async () => {
    hub
      .withDraft(smallMenu(), 3)
      .withPublished(smallMenu())
      .on('PUT', '/v1/admin/menu/draft', {
        status: 200,
        body: { revision: 4, updatedAt: '2026-11-06T11:00:00.000Z' },
      })
      .install();
    renderApp();
    await openSection('Toppings & modifiers');
    const cell = await screen.findByLabelText('Pepperoni large price');
    fireEvent.change(cell, { target: { value: '2.25' } });
    expect(screen.getByText('● Unsaved changes')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);

    const put = hub.callsTo('PUT', '/v1/admin/menu/draft');
    expect(put).toHaveLength(1);
    const body = put[0]!.body as { document: MenuDocument; expectedRevision: number };
    expect(body.expectedRevision).toBe(3);
    const pepperoni = body.document.modifiers.find((m) => m.id === 'pepperoni')!;
    expect(pepperoni.pricesBySize).toEqual({ small: 125, large: 225 });
    expect(screen.getByText('Editing draft revision 4')).toBeTruthy();
  });

  it('shows the hub’s 422 issues on the rows they point at', async () => {
    hub
      .withDraft(smallMenu(), 3)
      .withPublished(smallMenu())
      .on('PUT', '/v1/admin/menu/draft', () =>
        envelope(422, 'MENU_INVALID', 'The menu document has problems', {
          details: {
            issues: [
              {
                path: 'items.1.variants.0.priceCents',
                message: 'Too small: expected number to be >=0',
              },
              { path: 'coupons.0.code', message: 'Invalid string: must match pattern' },
            ],
          },
          path: 'document',
        }),
      )
      .install();
    renderApp();
    await openSection('Items & sizes');
    await expandRow('row-items-1', /^Breadsticks/);
    const price = await screen.findByLabelText('Breadsticks Regular price');
    fireEvent.change(price, { target: { value: '6.49' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));

    await screen.findByText('The hub found 2 problems with the menu.');
    const breadsticks = screen.getByTestId('row-items-1');
    expect(within(breadsticks).getByText('variants.0.priceCents')).toBeTruthy();
    expect(within(breadsticks).getByText(/Too small/)).toBeTruthy();
    // The pizza row has nothing to fix.
    expect(within(screen.getByTestId('row-items-0')).queryByRole('alert')).toBeNull();
    // Coupons section shows a problem count in the nav.
    const nav = screen.getByRole('navigation', { name: 'Menu sections' });
    expect(within(nav).getByRole('button', { name: /^Coupons/ }).textContent).toContain('1');
  });

  it('stops locally when the document is invalid and does not call the hub', async () => {
    hub.withDraft(smallMenu(), 3).withPublished(smallMenu()).install();
    renderApp();
    await openSection('Categories');
    const pizza = await screen.findByTestId('row-categories-0');
    fireEvent.click(within(pizza).getByRole('button', { name: /^Pizza/ }));
    fireEvent.change(within(pizza).getByLabelText('Name'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText('1 problem to fix before this can be saved.');
    expect(within(screen.getByTestId('row-categories-0')).getByText('name')).toBeTruthy();
    expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(0);
  });

  it('explains a 409 conflict and offers a reload', async () => {
    const theirs = smallMenu();
    theirs.items[1]!.name = 'Their Breadsticks';
    let revision = 3;
    hub
      .on('GET', '/v1/admin/menu/draft', () => ({
        status: 200,
        body: {
          revision,
          updatedAt: '2026-11-06T10:00:00.000Z',
          updatedBy: null,
          document: revision === 3 ? smallMenu() : theirs,
        },
      }))
      .withPublished(smallMenu())
      .on('PUT', '/v1/admin/menu/draft', () =>
        envelope(409, 'DRAFT_CONFLICT', 'Draft was changed by someone else', {
          details: { expectedRevision: 3, actualRevision: 4 },
          path: 'expectedRevision',
        }),
      )
      .install();
    renderApp();
    await openSection('Items & sizes');
    await expandRow('row-items-1', /^Breadsticks/);
    fireEvent.change(await screen.findByLabelText('Breadsticks Regular price'), {
      target: { value: '6.49' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));

    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toContain('Someone else saved this menu');
    revision = 4;
    fireEvent.click(within(banner).getByRole('button', { name: 'Reload' }));
    expect(await screen.findByText('Editing draft revision 4')).toBeTruthy();
    expect(await screen.findByText('Their Breadsticks')).toBeTruthy();
  });
});

describe('changes and publishing', () => {
  it('lists an added item and a changed price against the published menu', async () => {
    const draft = smallMenu();
    draft.modifiers[0]!.pricesBySize = { small: 125, large: 225 };
    draft.items.push({
      ...draft.items[1]!,
      id: 'garlic_knots',
      name: 'Garlic Knots',
      variants: [
        {
          id: 'regular',
          sizeKey: 'regular',
          name: 'Regular',
          priceCents: 549,
          sortOrder: 0,
          allowsSections: true,
        },
      ],
    });
    hub.withDraft(draft, 3).withPublished(smallMenu(), 2).install();
    renderApp();
    await screen.findByText('Editing draft revision 3');
    fireEvent.click(getNavItem('Changes'));
    expect(await screen.findByText('Added item Garlic Knots')).toBeTruthy();
    expect(screen.getByText('Pepperoni large price $2.00 → $2.25')).toBeTruthy();
    expect(screen.getByText(/^Changes versus published version 2/)).toBeTruthy();
  });

  it('publishes with an Idempotency-Key and shows the new version', async () => {
    hub
      .withDraft(smallMenu(), 3)
      .withPublished(smallMenu(), 2)
      .on('POST', '/v1/admin/menu/publish', {
        status: 201,
        body: {
          menuVersionId: '00000000-0000-7000-8000-000000000003',
          version: 3,
          checksum: 'b'.repeat(64),
          publishedAt: '2026-11-06T12:00:00.000Z',
        },
      })
      .on('GET', '/v1/admin/menu/versions', { status: 200, body: { versions: [] } })
      .install();
    renderApp();
    await screen.findByText('Editing draft revision 3');
    fireEvent.click(getNavItem('Changes'));
    fireEvent.change(await screen.findByLabelText('Notes for this version (optional)'), {
      target: { value: 'Winter prices' },
    });
    const button = screen.getByRole('button', { name: 'Publish version 3' });
    expect(button.hasAttribute('disabled')).toBe(false);
    fireEvent.click(button);

    expect((await screen.findByText(/^Published version 3 at/)).textContent).toContain(
      'Published version 3',
    );
    const post = hub.callsTo('POST', '/v1/admin/menu/publish');
    expect(post).toHaveLength(1);
    expect(post[0]!.headers['idempotency-key']).toMatch(/^publish-[0-9a-f-]{32,36}$/);
    // The revision on screen goes with it, so the hub publishes only what was reviewed.
    expect(post[0]!.body).toEqual({ notes: 'Winter prices', expectedRevision: 3 });
  });

  it('will not publish while there are unsaved edits', async () => {
    hub.withDraft(smallMenu(), 3).withPublished(smallMenu(), 2).install();
    renderApp();
    await openSection('Items & sizes');
    await expandRow('row-items-1', /^Breadsticks/);
    fireEvent.change(await screen.findByLabelText('Breadsticks Regular price'), {
      target: { value: '6.49' },
    });
    fireEvent.click(getNavItem('Changes'));
    const button = await screen.findByRole('button', { name: 'Publish version 3' });
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('Save the draft first.')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText('Breadsticks › Regular price $5.99 → $6.49')).toBeTruthy();
    });
  });
});

describe('printing a group default (Q-43)', () => {
  it('can keep the regular crust off tickets and turn it back on', async () => {
    const menu = smallMenu();
    menu.modifiers.push({ ...menu.modifiers[0]!, id: 'crust_regular', name: 'Regular crust' });
    menu.modifierGroups.push({
      id: 'crust',
      name: 'Crust',
      minSelect: 1,
      maxSelect: 1,
      defaultModifierIds: ['crust_regular'],
      modifierIds: ['crust_regular'],
      portionable: false,
      sortOrder: 2,
    });
    hub
      .withDraft(menu, 3)
      .withPublished(smallMenu())
      .on('PUT', '/v1/admin/menu/draft', {
        status: 200,
        body: { revision: 4, updatedAt: '2026-11-06T11:00:00.000Z' },
      })
      .install();
    renderApp();
    await openSection('Modifier groups');
    // A group without a default has no such switch.
    const toppings = await expandRow(rowDomId('modifierGroups.0'), /^Toppings/);
    expect(within(toppings).queryByRole('switch', { name: /default on tickets/ })).toBeNull();
    const crust = await expandRow(rowDomId('modifierGroups.1'), /^Crust/);
    const toggle = within(crust).getByRole('switch', { name: 'Print the default on tickets' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe('Print only when changed');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    const saved = (
      hub.callsTo('PUT', '/v1/admin/menu/draft')[0]!.body as { document: MenuDocument }
    ).document.modifierGroups[1];
    expect(saved?.printDefault).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(2);
    });
    const again = (
      hub.callsTo('PUT', '/v1/admin/menu/draft')[1]!.body as { document: MenuDocument }
    ).document.modifierGroups[1];
    expect(again !== undefined && 'printDefault' in again).toBe(false);
  });

  it('makes a group forced, warns when a default answers it, and saves it (owner, 2026-11-09)', async () => {
    const menu = smallMenu();
    hub
      .withDraft(menu, 3)
      .withPublished(smallMenu())
      .on('PUT', '/v1/admin/menu/draft', {
        status: 200,
        body: { revision: 4, updatedAt: '2026-11-06T11:00:00.000Z' },
      })
      .install();
    renderApp();
    await openSection('Modifier groups');
    const toppings = await expandRow(rowDomId('modifierGroups.0'), /^Toppings/);
    const forced = within(toppings).getByRole('switch', { name: 'Forced: the cashier must pick' });
    expect(forced.getAttribute('aria-checked')).toBe('false');
    expect(forced.textContent).toBe('Optional');
    fireEvent.click(forced);
    expect(forced.getAttribute('aria-checked')).toBe('true');
    expect(within(toppings).getByLabelText<HTMLInputElement>('Must pick at least').value).toBe('1');
    expect(within(toppings).queryByRole('note')).toBeNull();
    // A default would answer the question for the cashier: say so.
    const byDefault = () =>
      within(within(toppings).getByRole('group', { name: 'Picked by default' })).getByRole(
        'button',
        { name: /Pepperoni/ },
      );
    fireEvent.click(byDefault());
    expect(within(toppings).getByRole('note').textContent).toMatch(/never asked/);
    fireEvent.click(byDefault());
    expect(within(toppings).queryByRole('note')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    const saved = (
      hub.callsTo('PUT', '/v1/admin/menu/draft')[0]!.body as { document: MenuDocument }
    ).document.modifierGroups[0];
    expect(saved?.minSelect).toBe(1);
    // Off again: optional.
    fireEvent.click(forced);
    expect(within(toppings).getByLabelText<HTMLInputElement>('Must pick at least').value).toBe('0');
  });
});
