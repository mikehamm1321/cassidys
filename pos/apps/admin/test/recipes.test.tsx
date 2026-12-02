import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  EMPTY_RECIPE_VERSION,
  MenuDocumentSchema,
  type MenuDocument,
  type RecipeAdminRecipe,
} from '@cassidys/contracts';
import { Editor } from '../src/components/Editor';
import {
  RECIPES_NOT_IN_DRAFT,
  RECIPES_NOT_IN_VERSION,
  RECIPES_VIEW_ONLY,
} from '../src/components/sections/RecipesSection';
import { formatOunces, parseOunces, sizesFor } from '../src/components/sections/recipeModel';
import { NO_ISSUES, type EditorSection } from '../src/model/issues';
import { UnsavedChangesProvider, useUnsavedChanges } from '../src/state/unsaved';
import { FakeHub, envelope } from './fake-hub';
import { smallMenuInput } from './fixtures/menu';

const V1 = '1'.repeat(64);
const V2 = '2'.repeat(64);
const V3 = '3'.repeat(64);

/** The small test menu plus a two-size specialty (Small, Medium) whose recipe is pepperoni and olive. */
function menu(): MenuDocument {
  const input = smallMenuInput();
  input.modifiers.push({ id: 'olive', name: 'Black Olive', allowsPortions: true });
  input.modifierGroups[0]?.modifierIds.push('olive');
  input.items.push({
    id: 'pizza_combo',
    categoryId: 'pizza',
    name: 'Combo',
    kind: 'PIZZA',
    taxCategoryId: 'prepared_food',
    variants: [
      { id: 'small', sizeKey: 'small', name: 'Small', priceCents: 1299, sortOrder: 1 },
      { id: 'medium', sizeKey: 'medium', name: 'Medium', priceCents: 1599, sortOrder: 2 },
    ],
    modifierGroupIds: ['toppings'],
    recipe: { includedModifierIds: ['pepperoni', 'olive'] },
  });
  return MenuDocumentSchema.parse(input);
}

const r = (ingredientKey: string, sizeKey: string, position: number, milliOunces: number) => ({
  recipeKey: 'pizza_combo',
  ingredientKey,
  sizeKey,
  position,
  milliOunces,
});
const COMBO: RecipeAdminRecipe = {
  recipeKey: 'pizza_combo',
  version: V1,
  rows: [
    r('Cheese', 'small', 0, 3000),
    r('pepperoni', 'small', 1, 1500),
    r('pepperoni', 'medium', 1, 2000),
    r('mushroom', 'small', 2, 500),
    // A size the item no longer has: no box for it.
    r('mushroom', 'large', 2, 900),
  ],
};

let section: EditorSection = 'recipes';
function EditorHarness({ start, readOnly }: { start: EditorSection; readOnly: boolean }) {
  const [current, setCurrent] = useState<EditorSection>(start);
  section = current;
  return (
    <Editor
      doc={menu()}
      onChange={() => undefined}
      issues={NO_ISSUES}
      section={current}
      onSectionChange={setCurrent}
      readOnly={readOnly}
    />
  );
}
/** The editor inside the shared unsaved-changes question, as the app has it. */
function Harness({
  start = 'recipes',
  readOnly = false,
  children,
}: {
  start?: EditorSection;
  readOnly?: boolean;
  children?: ReactNode;
}) {
  return (
    <UnsavedChangesProvider>
      <EditorHarness start={start} readOnly={readOnly} />
      {children}
    </UnsavedChangesProvider>
  );
}

/** The shared question is up, naming `what`. */
async function asked(what: string): Promise<HTMLElement> {
  const ask = await screen.findByRole('alertdialog', { name: 'Leave without saving?' });
  expect(within(ask).getByText(`Your changes to ${what} will be lost.`)).toBeTruthy();
  return ask;
}
async function answer(ask: HTMLElement, button: 'Stay' | 'Leave without saving') {
  fireEvent.click(within(ask).getByRole('button', { name: button }));
  await waitFor(() => {
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
}

const box = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const type = (label: string, value: string) => {
  fireEvent.change(box(label), { target: { value } });
};
const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save amounts' });
const ingredientsInTable = () =>
  within(screen.getByRole('table'))
    .getAllByRole('rowheader')
    .map((h) => h.textContent);

async function openCombo(hub: FakeHub) {
  hub.install();
  render(<Harness />);
  fireEvent.change(await screen.findByLabelText('Recipe'), { target: { value: 'pizza_combo' } });
  await screen.findByRole('heading', { name: 'Combo' });
}

describe('recipe amounts in the back office (wave 15)', () => {
  let hub: FakeHub;
  let confirm: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    hub = new FakeHub().on('GET', '/v1/admin/recipes', {
      status: 200,
      body: { recipes: [COMBO] },
    });
    confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads typed ounces exactly into thousandths, never through floating point', () => {
    expect(parseOunces('.75')).toEqual({ kind: 'ok', milli: 750 });
    expect(parseOunces('10.5')).toEqual({ kind: 'ok', milli: 10500 });
    expect(parseOunces('3')).toEqual({ kind: 'ok', milli: 3000 });
    expect(parseOunces('0.375')).toEqual({ kind: 'ok', milli: 375 });
    expect(parseOunces(' 1.15 ')).toEqual({ kind: 'ok', milli: 1150 });
    // 1.005 × 1000 in binary floating point is 1004.999…: read as digits it is exactly 1005.
    expect(parseOunces('1.005')).toEqual({ kind: 'ok', milli: 1005 });
    expect(parseOunces('')).toEqual({ kind: 'blank' });
    for (const bad of ['0', '.000', '1.2345', '3oz', '1,5', '-1', '1e3', '1000'])
      expect(parseOunces(bad).kind, bad).toBe('bad');
    expect(parseOunces('999')).toEqual({ kind: 'ok', milli: 999_000 });
    expect(formatOunces(750)).toBe('0.75');
    expect(formatOunces(10500)).toBe('10.5');
    expect(formatOunces(3000)).toBe('3');
    expect(formatOunces(375)).toBe('0.375');
  });

  it('shows a column per size of the item; build your own has every pizza size', () => {
    expect(sizesFor(menu(), 'pizza_combo').map((s) => s.sizeKey)).toEqual(['small', 'medium']);
    expect(sizesFor(menu(), 'byo').map((s) => s.sizeKey)).toEqual(['small', 'large', 'medium']);
    expect(sizesFor(menu(), 'breadsticks').map((s) => s.sizeKey)).toEqual(['regular']);
  });

  it('is the Recipes section after Items & sizes, and says amounts are not in the draft', async () => {
    await openCombo(hub);
    const nav = screen.getByRole('navigation', { name: 'Menu sections' });
    const labels = within(nav)
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(labels.indexOf('Recipes')).toBe(labels.findIndex((l) => l.startsWith('Items')) + 1);
    expect(screen.getByText(RECIPES_NOT_IN_DRAFT)).toBeTruthy();
    expect(RECIPES_NOT_IN_DRAFT).toBe(
      'Amounts are used on kitchen tickets as soon as you save. They are not part of the menu draft.',
    );
    expect(ingredientsInTable()).toEqual(['Cheese', 'Pepperoni', 'Mushroom']);
    expect(box('Pepperoni, Small, ounces').value).toBe('1.5');
    expect(box('Pepperoni, Medium, ounces').value).toBe('2');
    expect(box('Cheese, Medium, ounces').value).toBe('');
    // The item has no Large: no box, and a note that the stored Large amount goes on save.
    expect(screen.queryByLabelText('Mushroom, Large, ounces')).toBeNull();
    expect(screen.getByText(/sizes this item does not have \(large\)/)).toBeTruthy();
  });

  it('saves .75 as 750 and 10.5 as 10500, in recipe order, with the loaded version', async () => {
    hub.on('PUT', '/v1/admin/recipes/pizza_combo', (call) => ({
      status: 200,
      body: {
        recipeKey: 'pizza_combo',
        version: V2,
        rows: (
          call.body as { ingredients: { ingredientKey: string; amounts: Record<string, number> }[] }
        ).ingredients.flatMap((ing, position) =>
          Object.entries(ing.amounts).map(([sizeKey, milli]) =>
            r(ing.ingredientKey, sizeKey, position, milli),
          ),
        ),
      },
    }));
    await openCombo(hub);
    expect(saveButton().disabled).toBe(true);
    type('Pepperoni, Small, ounces', '.75');
    type('Cheese, Medium, ounces', '10.5');
    expect(screen.getByText(/Unsaved changes to Combo/)).toBeTruthy();
    fireEvent.click(saveButton());
    await screen.findByText('Saved. Kitchen tickets use these amounts from now on.');
    const [put] = hub.callsTo('PUT', '/v1/admin/recipes/pizza_combo');
    expect(put?.headers['idempotency-key']).toMatch(/^recipe-/);
    expect(put?.body).toEqual({
      expectedVersion: V1,
      ingredients: [
        { ingredientKey: 'Cheese', amounts: { small: 3000, medium: 10500 } },
        { ingredientKey: 'pepperoni', amounts: { small: 750, medium: 2000 } },
        { ingredientKey: 'mushroom', amounts: { small: 500 } },
      ],
    });
    expect(screen.queryByText(/Unsaved changes to Combo/)).toBeNull();
    expect(box('Pepperoni, Small, ounces').value).toBe('0.75');
    expect(saveButton().disabled).toBe(true);
  });

  it('names a bad entry and blocks Save until it is fixed', async () => {
    await openCombo(hub);
    type('Pepperoni, Small, ounces', '3oz');
    type('Mushroom, Small, ounces', '0');
    const alert = screen.getByRole('alert').textContent;
    expect(alert).toContain('Pepperoni, Small: "3oz" is not an amount in ounces');
    expect(alert).toContain('Mushroom, Small: must be more than 0');
    expect(saveButton().disabled).toBe(true);
    type('Pepperoni, Small, ounces', '3');
    type('Mushroom, Small, ounces', '');
    // A row with no amount at all is named too.
    expect(screen.getByRole('alert').textContent).toContain(
      'Mushroom: enter an amount for at least one size, or remove the row',
    );
    expect(saveButton().disabled).toBe(true);
    type('Mushroom, Small, ounces', '.5');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(saveButton().disabled).toBe(false);
  });

  it('adds, removes and reorders ingredients', async () => {
    hub.on('PUT', '/v1/admin/recipes/pizza_combo', {
      status: 200,
      body: { recipeKey: 'pizza_combo', version: V2, rows: [r('Dough', 'small', 0, 11000)] },
    });
    await openCombo(hub);
    fireEvent.click(screen.getByRole('button', { name: 'Move Mushroom up' }));
    expect(ingredientsInTable()).toEqual(['Cheese', 'Mushroom', 'Pepperoni']);
    fireEvent.click(screen.getByRole('button', { name: 'Move Cheese down' }));
    expect(ingredientsInTable()).toEqual(['Mushroom', 'Cheese', 'Pepperoni']);
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Move Mushroom up' }).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Cheese' }));
    expect(ingredientsInTable()).toEqual(['Mushroom', 'Pepperoni']);

    fireEvent.change(screen.getByLabelText('A topping from the menu'), {
      target: { value: 'olive' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add topping' }));
    type('Or a base ingredient by name', 'Pizza  Sauce');
    fireEvent.click(screen.getByRole('button', { name: 'Add base ingredient' }));
    expect(ingredientsInTable()).toEqual(['Mushroom', 'Pepperoni', 'Black Olive', 'Pizza Sauce']);
    // A typed name that is a topping, a repeat, or has odd characters is refused, named.
    type('Or a base ingredient by name', 'pepperoni');
    fireEvent.click(screen.getByRole('button', { name: 'Add base ingredient' }));
    const alerts = () =>
      screen
        .getAllByRole('alert')
        .map((a) => a.textContent)
        .join('\n');
    expect(alerts()).toContain('Pepperoni is a topping: pick it from the list instead');
    type('Or a base ingredient by name', 'Garlic/Spread');
    fireEvent.click(screen.getByRole('button', { name: 'Add base ingredient' }));
    expect(alerts()).toContain('Use letters, digits and spaces only');
    type('Or a base ingredient by name', 'pizza sauce');
    fireEvent.click(screen.getByRole('button', { name: 'Add base ingredient' }));
    expect(alerts()).toContain('pizza sauce is already in this recipe');
    type('Or a base ingredient by name', '');

    type('Black Olive, Medium, ounces', '1.25');
    type('Pizza Sauce, Small, ounces', '4');
    fireEvent.click(saveButton());
    await screen.findByText(/^Saved\./);
    expect(hub.callsTo('PUT', '/v1/admin/recipes/pizza_combo')[0]?.body).toEqual({
      expectedVersion: V1,
      ingredients: [
        { ingredientKey: 'mushroom', amounts: { small: 500 } },
        { ingredientKey: 'pepperoni', amounts: { small: 1500, medium: 2000 } },
        { ingredientKey: 'olive', amounts: { medium: 1250 } },
        { ingredientKey: 'Pizza Sauce', amounts: { small: 4000 } },
      ],
    });
  });

  it('warns about a recipe topping with no amounts and amounts for a topping not in the recipe', async () => {
    await openCombo(hub);
    const notes = () => screen.getAllByRole('note').map((n) => n.textContent);
    expect(notes()).toEqual([
      expect.stringContaining(
        'Black Olive is in this pizza’s specialty recipe but has no amounts here.',
      ),
      expect.stringContaining(
        'amounts are set for Mushroom, but this pizza’s specialty recipe does not include it.',
      ),
    ]);
    // Nothing is changed for them until the manager taps.
    expect(ingredientsInTable()).toEqual(['Cheese', 'Pepperoni', 'Mushroom']);
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add a row for Black Olive' }));
    expect(ingredientsInTable()).toEqual(['Cheese', 'Pepperoni', 'Mushroom', 'Black Olive']);
    expect(notes()).toHaveLength(1);
    // Build your own has no specialty recipe: no warnings.
    fireEvent.change(screen.getByLabelText('Recipe'), { target: { value: 'byo' } });
    await answer(await asked('the amounts for Combo'), 'Stay');
    fireEvent.change(screen.getByLabelText('Recipe'), { target: { value: 'byo' } });
    await answer(await asked('the amounts for Combo'), 'Leave without saving');
    await screen.findByRole('heading', { name: 'Build your own' });
    expect(screen.queryAllByRole('note')).toEqual([]);
    expect(screen.getByText(/No amounts yet for Build your own/)).toBeTruthy();
  });

  it('on a conflict says so and keeps what was typed until Reload', async () => {
    let lists = 0;
    hub
      .on('GET', '/v1/admin/recipes', () => {
        lists++;
        return {
          status: 200,
          body: {
            recipes: [
              lists === 1
                ? COMBO
                : { recipeKey: 'pizza_combo', version: V3, rows: [r('Cheese', 'small', 0, 2500)] },
            ],
          },
        };
      })
      .on(
        'PUT',
        '/v1/admin/recipes/pizza_combo',
        envelope(409, 'RECIPE_VERSION_CONFLICT', 'Someone else changed this recipe.', {
          details: { actualVersion: V3 },
        }),
      );
    await openCombo(hub);
    type('Cheese, Small, ounces', '4');
    fireEvent.click(saveButton());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Someone else changed this recipe. Reload to see their changes.',
    );
    expect(box('Cheese, Small, ounces').value).toBe('4');
    expect(screen.getByText(/Unsaved changes to Combo/)).toBeTruthy();
    fireEvent.click(within(alert).getByRole('button', { name: 'Reload' }));
    await waitFor(() => {
      expect(box('Cheese, Small, ounces').value).toBe('2.5');
    });
    expect(ingredientsInTable()).toEqual(['Cheese']);
    expect(screen.queryByText(/Someone else changed/)).toBeNull();
  });

  it('shows the hub refusals by row', async () => {
    hub.on(
      'PUT',
      '/v1/admin/recipes/pizza_combo',
      envelope(422, 'RECIPE_INVALID', 'The recipe has problems', {
        details: {
          issues: [
            {
              path: 'ingredients.1.amounts.medium',
              message: 'Row 2 (Pepperoni): Combo has no size "medium" on the published menu.',
            },
          ],
        },
      }),
    );
    await openCombo(hub);
    type('Cheese, Small, ounces', '4');
    fireEvent.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Row 2 (Pepperoni): Combo has no size "medium" on the published menu.',
    );
    expect(box('Cheese, Small, ounces').value).toBe('4');
  });

  // Wave 26 (backlog 9): another section asks the shared question, not the browser's confirm.
  it('asks before leaving with unsaved amounts, and Discard puts them back', async () => {
    await openCombo(hub);
    type('Cheese, Small, ounces', '4');
    const nav = screen.getByRole('navigation', { name: 'Menu sections' });
    fireEvent.click(within(nav).getByRole('button', { name: /^Categories/ }));
    await answer(await asked('the amounts for Combo'), 'Stay');
    expect(section).toBe('recipes');
    expect(box('Cheese, Small, ounces').value).toBe('4');
    // Another recipe asks too.
    fireEvent.change(screen.getByLabelText('Recipe'), { target: { value: 'byo' } });
    await answer(await asked('the amounts for Combo'), 'Stay');
    expect(screen.getByRole('heading', { name: 'Combo' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(box('Cheese, Small, ounces').value).toBe('3');
    fireEvent.click(within(nav).getByRole('button', { name: /^Categories/ }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(section).toBe('categories');
    expect(confirm).not.toHaveBeenCalled();
  });

  // Wave 25: the shell's side menu, Sign out and closing the tab ask about them too.
  it('puts unsaved amounts in the shared leave question, and takes them out on Discard', async () => {
    hub.install();
    function Probe() {
      const { confirmLeave } = useUnsavedChanges();
      return (
        <button
          type="button"
          onClick={() => {
            void confirmLeave('view');
          }}
        >
          Go elsewhere
        </button>
      );
    }
    render(
      <Harness>
        <Probe />
      </Harness>,
    );
    fireEvent.change(await screen.findByLabelText('Recipe'), { target: { value: 'pizza_combo' } });
    await screen.findByRole('heading', { name: 'Combo' });
    type('Cheese, Small, ounces', '4');
    fireEvent.click(screen.getByRole('button', { name: 'Go elsewhere' }));
    const ask = await screen.findByRole('alertdialog', { name: 'Leave without saving?' });
    expect(
      within(ask).getByText('Your changes to the amounts for Combo will be lost.'),
    ).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: 'Stay' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go elsewhere' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('leaves when the manager agrees to drop the changes', async () => {
    await openCombo(hub);
    type('Cheese, Small, ounces', '4');
    const nav = screen.getByRole('navigation', { name: 'Menu sections' });
    fireEvent.click(within(nav).getByRole('button', { name: /^Categories/ }));
    await answer(await asked('the amounts for Combo'), 'Leave without saving');
    expect(section).toBe('categories');
  });

  it('after Save, another section asks nothing', async () => {
    hub.on('PUT', '/v1/admin/recipes/pizza_combo', {
      status: 200,
      body: { recipeKey: 'pizza_combo', version: V2, rows: [r('Cheese', 'small', 0, 4000)] },
    });
    await openCombo(hub);
    type('Cheese, Small, ounces', '4');
    fireEvent.click(saveButton());
    await screen.findByText(/^Saved\./);
    const nav = screen.getByRole('navigation', { name: 'Menu sections' });
    fireEvent.click(within(nav).getByRole('button', { name: /^Categories/ }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(section).toBe('categories');
  });

  it('read only (no right to change the menu): shows the amounts, nothing can be changed', async () => {
    hub.install();
    render(<Harness readOnly />);
    fireEvent.change(await screen.findByLabelText('Recipe'), { target: { value: 'pizza_combo' } });
    await screen.findByRole('heading', { name: 'Combo' });
    expect(screen.getByText(RECIPES_VIEW_ONLY)).toBeTruthy();
    expect(screen.queryByText(/Open the Editor/)).toBeNull();
    expect(box('Pepperoni, Small, ounces').value).toBe('1.5');
    // Disabled by the fieldset around them (what the browser goes by).
    expect(box('Pepperoni, Small, ounces').closest('fieldset[disabled]')).not.toBeNull();
    expect(
      screen.getByRole('button', { name: 'Remove Cheese' }).closest('fieldset[disabled]'),
    ).not.toBeNull();
    // Choosing another recipe to look at still works.
    expect(screen.getByLabelText('Recipe').closest('fieldset[disabled]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save amounts' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add base ingredient' })).toBeNull();
  });

  it('starts a new recipe from the empty version', async () => {
    hub.on('PUT', '/v1/admin/recipes/byo', {
      status: 200,
      body: {
        recipeKey: 'byo',
        version: V2,
        rows: [
          {
            recipeKey: 'byo',
            ingredientKey: 'Cheese',
            sizeKey: 'large',
            position: 0,
            milliOunces: 6000,
          },
        ],
      },
    });
    hub.install();
    render(<Harness />);
    fireEvent.change(await screen.findByLabelText('Recipe'), { target: { value: 'byo' } });
    await screen.findByRole('heading', { name: 'Build your own' });
    type('Or a base ingredient by name', 'Cheese');
    fireEvent.click(screen.getByRole('button', { name: 'Add base ingredient' }));
    type('Cheese, Large, ounces', '6');
    fireEvent.click(saveButton());
    await screen.findByText(/^Saved\./);
    expect(hub.callsTo('PUT', '/v1/admin/recipes/byo')[0]?.body).toEqual({
      expectedVersion: EMPTY_RECIPE_VERSION,
      ingredients: [{ ingredientKey: 'Cheese', amounts: { large: 6000 } }],
    });
  });

  it('opens an item recipe from "Edit amounts" in Items & sizes', async () => {
    hub.install();
    render(<Harness start="items" />);
    const card = screen.getByRole('region', { name: 'Combo' });
    // Open the card (its title button), then the link beside the specialty recipe chips.
    fireEvent.click(within(card).getByRole('button', { expanded: false }));
    fireEvent.click(within(card).getByRole('button', { name: 'Edit amounts for Combo' }));
    expect(section).toBe('recipes');
    await screen.findByRole('heading', { name: 'Combo' });
    expect(screen.getByLabelText<HTMLSelectElement>('Recipe').value).toBe('pizza_combo');
    expect(box('Pepperoni, Medium, ounces').value).toBe('2');
  });

  it('says plainly when the recipes cannot be loaded', async () => {
    hub.on('GET', '/v1/admin/recipes', envelope(503, 'ADMIN_UNAVAILABLE', 'Hub database is down'));
    hub.install();
    render(<Harness />);
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not load the recipes: Hub database is down',
    );
  });

  it('a published version shows no amounts and asks nothing of the hub', () => {
    hub.install();
    render(
      <Editor
        doc={menu()}
        onChange={() => undefined}
        issues={NO_ISSUES}
        section="recipes"
        onSectionChange={() => undefined}
        readOnly
        version
      />,
    );
    expect(screen.getByText(RECIPES_NOT_IN_VERSION)).toBeTruthy();
    // True to where the person is: the Versions tab points at the Editor's Recipes section.
    expect(RECIPES_NOT_IN_VERSION).toBe(
      'Recipe amounts are not part of a menu version. The Recipes section of the Editor shows the amounts in use now.',
    );
    expect(hub.callsTo('GET', '/v1/admin/recipes')).toEqual([]);
  });
});
