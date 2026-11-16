import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { MenuDocument } from '@cassidys/contracts';
import { FakeHub } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { navItem, renderApp } from './render';

/**
 * Backlog 10: one tap removes an item, a category or a coupon from the draft. It says so for
 * ten seconds with Undo; the toolbar has Undo and Redo (Ctrl+Z, Ctrl+Y outside a text box);
 * typing in one field is one step; Save draft starts the steps again.
 */
let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub()
    .withDraft(smallMenu(), 3)
    .withPublished(smallMenu())
    .on('PUT', '/v1/admin/menu/draft', {
      status: 200,
      body: { revision: 4, updatedAt: '2026-11-15T11:00:00.000Z' },
    });
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { fetch?: unknown }).fetch;
});

const sectionNav = () => screen.getByRole('navigation', { name: 'Menu sections' });
async function openSection(name: RegExp) {
  hub.install();
  renderApp();
  fireEvent.click(
    await within(await screen.findByRole('navigation', { name: 'Menu sections' })).findByRole(
      'button',
      { name },
    ),
  );
}
/** A row's Remove button, found by the row's name. */
const removeButton = async (row: string | RegExp) =>
  within(await screen.findByRole('region', { name: row })).getByRole('button', { name: 'Remove' });

/** The editor toolbar at the top of the page (beside Save draft). */
const toolbar = (name: 'Undo' | 'Redo') => {
  const bar = document.querySelector<HTMLElement>('.topbar-actions');
  if (bar === null) throw new Error('no toolbar');
  return within(bar).getByRole<HTMLButtonElement>('button', { name });
};

describe('removing from the menu draft can be undone', () => {
  it('an item: "Removed Breadsticks." with Undo, which puts it back where it was', async () => {
    await openSection(/^Items/);
    expect(toolbar('Undo').disabled).toBe(true);
    fireEvent.click(await removeButton('Breadsticks'));
    expect(screen.queryByRole('region', { name: 'Breadsticks' })).toBeNull();
    const message = (await screen.findByText('Removed Breadsticks.')).closest<HTMLElement>(
      '[role="status"]',
    );
    if (message === null) throw new Error('the message is not a status');
    // The draft has an unsaved change now.
    expect(screen.getByText(/Unsaved changes/)).toBeTruthy();
    fireEvent.click(within(message).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('region', { name: 'Breadsticks' })).toBeTruthy();
    expect(screen.queryByText('Removed Breadsticks.')).toBeNull();
    // Back to what was loaded: nothing unsaved.
    expect(screen.queryByText(/Unsaved changes/)).toBeNull();
    const editor = sectionNav().parentElement;
    if (editor === null) throw new Error('no editor');
    const titles = within(editor)
      .getAllByRole('region')
      .map((r) => r.getAttribute('aria-label'));
    expect(titles).toEqual(['Build Your Own Pizza', 'Breadsticks']);
  });

  it('a category and a coupon say so too', async () => {
    await openSection(/^Categories/);
    fireEvent.click(await removeButton('Sides'));
    expect(await screen.findByText('Removed Sides.')).toBeTruthy();
    fireEvent.click(within(sectionNav()).getByRole('button', { name: /^Coupons/ }));
    fireEvent.click(await removeButton(/SAVE5/));
    expect(await screen.findByText('Removed SAVE5.')).toBeTruthy();
    // Two removals, two steps back.
    fireEvent.click(toolbar('Undo'));
    expect(await screen.findByRole('region', { name: /SAVE5/ })).toBeTruthy();
    fireEvent.click(toolbar('Undo'));
    fireEvent.click(within(sectionNav()).getByRole('button', { name: /^Categories/ }));
    expect(await screen.findByRole('region', { name: 'Sides' })).toBeTruthy();
    expect(toolbar('Undo').disabled).toBe(true);
    // Redo takes the category out again.
    fireEvent.click(toolbar('Redo'));
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Sides' })).toBeNull();
    });
  });

  it('the message stays ten seconds, then goes (the toolbar Undo still works)', async () => {
    await openSection(/^Items/);
    const remove = await removeButton('Breadsticks');
    vi.useFakeTimers();
    fireEvent.click(remove);
    expect(screen.getByText('Removed Breadsticks.')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(9_900);
    });
    expect(screen.getByText('Removed Breadsticks.')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.queryByText('Removed Breadsticks.')).toBeNull();
    vi.useRealTimers();
    fireEvent.click(toolbar('Undo'));
    expect(await screen.findByRole('region', { name: 'Breadsticks' })).toBeTruthy();
  });

  it('Ctrl+Z and Ctrl+Y outside a text box; inside one they are left to the browser', async () => {
    await openSection(/^Items/);
    fireEvent.click(await removeButton('Breadsticks'));
    await screen.findByText('Removed Breadsticks.');
    // In the search box: the browser's own undo, the draft is untouched.
    const search = screen.getByRole('searchbox', { name: 'Find an item' });
    search.focus();
    fireEvent.keyDown(search, { key: 'z', ctrlKey: true });
    expect(screen.queryByRole('region', { name: 'Breadsticks' })).toBeNull();
    // On the page: undo, then redo.
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(await screen.findByRole('region', { name: 'Breadsticks' })).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'y', ctrlKey: true });
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Breadsticks' })).toBeNull();
    });
  });

  it('typing a name is one step: one Undo puts the whole name back', async () => {
    await openSection(/^Items/);
    const card = await screen.findByRole('region', { name: 'Breadsticks' });
    fireEvent.click(within(card).getByRole('button', { expanded: false }));
    const name = within(card).getByLabelText<HTMLInputElement>('Name');
    for (const text of ['G', 'Ga', 'Gar', 'Garl', 'Garlic'])
      fireEvent.change(name, { target: { value: text } });
    expect(name.value).toBe('Garlic');
    fireEvent.click(toolbar('Undo'));
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Breadsticks' })).toBeTruthy();
    });
    expect(toolbar('Undo').disabled).toBe(true);
  });

  it('Save draft starts the steps again', async () => {
    await openSection(/^Items/);
    fireEvent.click(await removeButton('Breadsticks'));
    expect(toolbar('Undo').disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    expect(toolbar('Undo').disabled).toBe(true);
    const saved = hub.callsTo('PUT', '/v1/admin/menu/draft')[0]?.body as {
      document: MenuDocument;
    };
    expect(saved.document.items.map((i) => i.name)).toEqual(['Build Your Own Pizza']);
  });
});

describe('the menu without the right to change it (read only)', () => {
  it('rows open to look inside; every control in them is disabled; no Remove, no Add', async () => {
    hub.on('GET', '/v1/auth/session', {
      status: 200,
      body: {
        sessionId: 's-cash',
        locationId: 'loc_hub',
        deviceId: 'd-test',
        employee: { id: 'e-cash', displayName: 'Casey', roleId: 'CASHIER' },
        permissions: ['MENU_VIEW'],
      },
    });
    hub.install();
    renderApp();
    fireEvent.click(await navItem('Editor'));
    const card = await screen.findByRole('region', { name: 'Breadsticks' });
    const open = within(card).getByRole<HTMLButtonElement>('button', { expanded: false });
    expect(open.closest('fieldset[disabled]')).toBeNull();
    fireEvent.click(open);
    const name = within(card).getByLabelText<HTMLInputElement>('Name');
    expect(name.value).toBe('Breadsticks');
    expect(name.closest('fieldset[disabled]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add item/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    // The search still finds.
    const search = screen.getByRole('searchbox', { name: 'Find an item' });
    expect(search.closest('fieldset[disabled]')).toBeNull();
    fireEvent.change(search, { target: { value: 'bread' } });
    expect(screen.queryByRole('region', { name: 'Build Your Own Pizza' })).toBeNull();
    // Moving between sections still works.
    fireEvent.click(within(sectionNav()).getByRole('button', { name: /^Categories/ }));
    expect(await screen.findByRole('region', { name: 'Sides' })).toBeTruthy();
  });
});
