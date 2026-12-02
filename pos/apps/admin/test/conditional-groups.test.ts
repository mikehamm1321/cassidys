import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { MenuDocument } from '@cassidys/contracts';
import { diffMenus } from '../src/model/diff';
import { rowDomId } from '../src/model/issues';
import { FakeHub } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp } from './render';

/**
 * Wave 17 (owner, 2026-11-13): a group may be asked only when one of some other group's
 * choices is on the line (a sandwich's dressing with a side salad). The editor keeps the
 * field through load, edit and save, edits it with a picker, and the Changes tab says it.
 */
let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

/** The small test menu plus a side group (index 1) and a dressing group (index 2). */
function sandwichMenu(requires?: string[]): MenuDocument {
  const menu = smallMenu();
  const choice = (id: string, name: string) => ({
    ...menu.modifiers[0]!,
    id,
    name,
    pricesBySize: {},
    allowsPortions: false,
    countsAsTopping: false,
  });
  menu.modifiers.push(
    choice('chips', 'Chips'),
    choice('side_salad', 'Side salad'),
    choice('ranch', 'Ranch'),
    choice('no_dressing', 'No dressing'),
  );
  menu.modifierGroups.push(
    {
      id: 'side',
      name: 'Side',
      minSelect: 1,
      maxSelect: 1,
      defaultModifierIds: [],
      modifierIds: ['chips', 'side_salad'],
      portionable: false,
      sortOrder: 2,
    },
    {
      id: 'dressing',
      name: 'Dressing',
      minSelect: 1,
      maxSelect: 1,
      defaultModifierIds: [],
      modifierIds: ['ranch', 'no_dressing'],
      portionable: false,
      sortOrder: 3,
      ...(requires === undefined ? {} : { requiresModifierIds: requires }),
    },
  );
  return menu;
}

const SAVED = { status: 200, body: { revision: 4, updatedAt: '2026-11-13T11:00:00.000Z' } };

async function openDressing() {
  fireEvent.click(await screen.findByRole('button', { name: /^Modifier groups/ }));
  const row = await screen.findByTestId(rowDomId('modifierGroups.2'));
  fireEvent.click(within(row).getByRole('button', { name: /^Dressing/ }));
  return within(row).getByRole('group', { name: 'Ask only when one of these is chosen' });
}

function savedGroup(call: number) {
  const body = hub.callsTo('PUT', '/v1/admin/menu/draft')[call]?.body as { document: MenuDocument };
  return body.document.modifierGroups.find((g) => g.id === 'dressing');
}

describe('“Ask only when one of these is chosen”', () => {
  it('picks the side salad, saves it, and clearing it removes the field', async () => {
    hub
      .withDraft(sandwichMenu(), 3)
      .withPublished(sandwichMenu())
      .on('PUT', '/v1/admin/menu/draft', SAVED)
      .install();
    renderApp();
    const picker = await openDressing();
    // Only other groups' choices: never the group's own, and never a loose modifier.
    const names = within(picker)
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(names).toEqual(['Pepperoni', 'Mushroom', 'Chips', 'Side salad']);
    const salad = within(picker).getByRole('button', { name: 'Side salad' });
    expect(salad.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(salad);
    expect(salad.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    expect(savedGroup(0)?.requiresModifierIds).toEqual(['side_salad']);

    fireEvent.click(salad);
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(2);
    });
    const again = savedGroup(1);
    expect(again !== undefined && 'requiresModifierIds' in again).toBe(false);
  });

  it('keeps a loaded condition through an unrelated edit and save', async () => {
    hub
      .withDraft(sandwichMenu(['side_salad']), 3)
      .withPublished(sandwichMenu(['side_salad']))
      .on('PUT', '/v1/admin/menu/draft', SAVED)
      .install();
    renderApp();
    const picker = await openDressing();
    expect(
      within(picker).getByRole('button', { name: 'Side salad' }).getAttribute('aria-pressed'),
    ).toBe('true');
    const row = await screen.findByTestId(rowDomId('modifierGroups.2'));
    fireEvent.change(within(row).getByLabelText('Name'), { target: { value: 'Salad dressing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    expect(savedGroup(0)).toMatchObject({
      name: 'Salad dressing',
      requiresModifierIds: ['side_salad'],
    });
  });

  it('drops a condition that becomes one of the group’s own choices', async () => {
    hub
      .withDraft(sandwichMenu(['side_salad']), 3)
      .withPublished(sandwichMenu(['side_salad']))
      .on('PUT', '/v1/admin/menu/draft', SAVED)
      .install();
    renderApp();
    await openDressing();
    const row = await screen.findByTestId(rowDomId('modifierGroups.2'));
    const choices = within(row).getByRole('group', { name: 'Choices in this group' });
    fireEvent.click(within(choices).getByRole('button', { name: 'Side salad' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    const saved = savedGroup(0);
    expect(saved?.modifierIds).toContain('side_salad');
    expect(saved !== undefined && 'requiresModifierIds' in saved).toBe(false);
  });
});

describe('the Changes tab', () => {
  it('describes adding, changing and removing a condition in menu names', () => {
    const before = sandwichMenu();
    expect(diffMenus(before, sandwichMenu(['side_salad'])).map((c) => c.text)).toEqual([
      'Dressing asked only when one of these is chosen (none) → Side salad',
    ]);
    expect(
      diffMenus(sandwichMenu(['side_salad']), sandwichMenu(['side_salad', 'chips'])).map(
        (c) => c.text,
      ),
    ).toEqual(['Dressing asked only when one of these is chosen Side salad → Side salad, Chips']);
    const [removed] = diffMenus(sandwichMenu(['side_salad']), before);
    expect(removed).toMatchObject({ section: 'modifierGroups' });
    expect(removed?.text).toBe(
      'Dressing asked only when one of these is chosen Side salad → (none)',
    );
  });
});
