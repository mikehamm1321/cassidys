import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BYO_PAN_RECIPE_KEY,
  BYO_RECIPE_KEY,
  EMPTY_RECIPE_VERSION,
  type MenuDocument,
  type RecipeAdminRecipe,
} from '@cassidys/contracts';
import { ApiError } from '../../api/menu-admin';
import { listRecipes, newRecipeSaveKey, saveRecipe } from '../../api/recipes';
import { useUnsavedChanges, useUnsavedWork } from '../../state/unsaved';
import { SelectField, TextField } from '../fields';
import {
  checkBaseName,
  hiddenSizes,
  ingredientName,
  ingredientsFromWork,
  recipeWarnings,
  sameWork,
  sizesFor,
  workFromRecipe,
  workProblems,
  type WorkRow,
} from './recipeModel';

export interface RecipesSectionProps {
  doc: MenuDocument;
  /** The recipe open on the screen; the editor keeps it so "Edit amounts" can open one. */
  recipeKey: string | undefined;
  onRecipeKeyChange: (recipeKey: string) => void;
  /** Looking, not changing (no MENU_EDIT): the amounts are shown, nothing can be changed. */
  readOnly?: boolean;
  /** Viewing a published menu version: amounts are not part of it. */
  version?: boolean;
}

/**
 * Unsaved amounts join the shared "Leave without saving?" question under this group, so
 * leaving the section or choosing another recipe asks about them alone.
 */
export const RECIPE_WORK = { group: 'menu-recipe' } as const;

export const RECIPES_NOT_IN_VERSION =
  'Recipe amounts are not part of a menu version. The Recipes section of the Editor shows the amounts in use now.';
export const RECIPES_VIEW_ONLY = 'Only a manager can change recipe amounts.';

export const RECIPES_NOT_IN_DRAFT =
  'Amounts are used on kitchen tickets as soon as you save. They are not part of the menu draft.';
export const RECIPE_CONFLICT_TEXT =
  'Someone else changed this recipe. Reload to see their changes.';

interface Open {
  key: string;
  /** The version the rows were loaded at; sent back on Save. */
  version: string | undefined;
  stored: RecipeAdminRecipe | undefined;
  baseline: WorkRow[];
}

/**
 * Wave 15: the ounces of each ingredient per size, one recipe at a time. Saved straight to
 * the hub's recipe table, not the menu draft; the hub checks every row against the published
 * menu and refuses a stale save (409) so two managers never overwrite each other unseen.
 */
export function RecipesSection(props: RecipesSectionProps) {
  const { doc, onRecipeKeyChange, readOnly = false, version = false } = props;
  const unsaved = useUnsavedChanges();
  const [recipes, setRecipes] = useState<Map<string, RecipeAdminRecipe> | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [open, setOpen] = useState<Open | undefined>();
  const [work, setWork] = useState<WorkRow[]>([]);
  const [pick, setPick] = useState('');
  const [baseText, setBaseText] = useState('');
  const [baseProblem, setBaseProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [hubProblems, setHubProblems] = useState<string[]>([]);
  const [saveError, setSaveError] = useState<string | undefined>();
  const [done, setDone] = useState<string | undefined>();

  const choices = useMemo(
    () => [
      { value: BYO_RECIPE_KEY, label: 'Build your own (base and each topping)' },
      { value: BYO_PAN_RECIPE_KEY, label: 'Build your own, pan crust (each topping)' },
      ...[...doc.items]
        .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'PIZZA' ? -1 : 1))
        .map((i) => ({
          value: i.id,
          label: i.kind === 'PIZZA' ? i.name : `${i.name} (not a pizza)`,
        })),
    ],
    [doc.items],
  );
  const recipeKey = props.recipeKey ?? choices[2]?.value ?? BYO_RECIPE_KEY;
  const recipeName =
    recipeKey === BYO_RECIPE_KEY
      ? 'Build your own'
      : recipeKey === BYO_PAN_RECIPE_KEY
        ? 'Build your own, pan crust'
        : (doc.items.find((i) => i.id === recipeKey)?.name ?? recipeKey);
  const sizes = useMemo(() => sizesFor(doc, recipeKey), [doc, recipeKey]);

  const openRecipe = useCallback((key: string, from: Map<string, RecipeAdminRecipe>) => {
    const stored = from.get(key);
    const baseline = workFromRecipe(stored);
    setOpen({ key, version: stored?.version, stored, baseline });
    setWork(baseline);
    setConflict(false);
    setHubProblems([]);
    setSaveError(undefined);
    setBaseProblem(undefined);
  }, []);

  const load = useCallback(async (): Promise<Map<string, RecipeAdminRecipe> | undefined> => {
    setLoadError(undefined);
    try {
      const list = await listRecipes();
      const map = new Map(list.map((r) => [r.recipeKey, r]));
      setRecipes(map);
      return map;
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }, []);

  useEffect(() => {
    // A published version has no amounts of its own; reading them needs only MENU_VIEW.
    if (version) return;
    void load();
  }, [load, version]);

  // Open the chosen recipe once the list is here (and whenever another one is chosen).
  useEffect(() => {
    if (recipes !== undefined && open?.key !== recipeKey) openRecipe(recipeKey, recipes);
  }, [recipes, recipeKey, open?.key, openRecipe]);

  const ready = open?.key === recipeKey;
  const dirty = ready && !sameWork(work, open.baseline, sizes);
  const problems = ready ? workProblems(doc, work, sizes) : [];
  const warnings = recipeWarnings(doc, recipeKey, work);
  const gone = ready ? hiddenSizes(open.stored, sizes) : [];

  // Leaving with unsaved amounts asks first, in the one shared question: another section,
  // another recipe, the side menu, Sign out, closing the page.
  useUnsavedWork(dirty && !readOnly ? `the amounts for ${recipeName}` : undefined, RECIPE_WORK);

  if (version) {
    return (
      <div className="section">
        <h2>Recipes</h2>
        <p className="banner banner-info">{RECIPES_NOT_IN_VERSION}</p>
      </div>
    );
  }

  const change = (next: WorkRow[]) => {
    setWork(next);
    setDone(undefined);
    setHubProblems([]);
  };
  const setCell = (index: number, sizeKey: string, text: string) => {
    change(
      work.map((r, i) => (i === index ? { ...r, cells: { ...r.cells, [sizeKey]: text } } : r)),
    );
  };
  const move = (index: number, by: -1 | 1) => {
    const to = index + by;
    if (to < 0 || to >= work.length) return;
    const next = [...work];
    const [row] = next.splice(index, 1);
    if (row !== undefined) next.splice(to, 0, row);
    change(next);
  };
  const add = (ingredientKey: string) => {
    if (work.some((r) => r.ingredientKey.toLowerCase() === ingredientKey.toLowerCase())) return;
    change([...work, { ingredientKey, cells: {} }]);
  };
  const toppingOptions = doc.modifiers
    .filter((m) => !work.some((r) => r.ingredientKey === m.id))
    .map((m) => ({ value: m.id, label: m.name }));

  const choose = (key: string) => {
    if (key === recipeKey) return;
    unsaved.leave(RECIPE_WORK, () => {
      setDone(undefined);
      onRecipeKeyChange(key);
    });
  };

  const reload = async () => {
    const map = await load();
    if (map !== undefined) openRecipe(recipeKey, map);
    setDone(undefined);
  };

  const save = async () => {
    if (!ready || problems.length > 0 || busy) return;
    setBusy(true);
    setSaveError(undefined);
    setHubProblems([]);
    setDone(undefined);
    try {
      const stored = await saveRecipe(
        recipeKey,
        {
          expectedVersion: open.version ?? EMPTY_RECIPE_VERSION,
          ingredients: ingredientsFromWork(work, sizes),
        },
        newRecipeSaveKey(),
      );
      const map = new Map(recipes);
      if (stored.rows.length === 0) map.delete(recipeKey);
      else map.set(recipeKey, stored);
      setRecipes(map);
      openRecipe(recipeKey, map);
      setDone('Saved. Kitchen tickets use these amounts from now on.');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'RECIPE_VERSION_CONFLICT') setConflict(true);
      else if (error instanceof ApiError && error.issues.length > 0)
        setHubProblems(error.issues.map((i) => i.message));
      else setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const discard = () => {
    if (recipes !== undefined) openRecipe(recipeKey, recipes);
    setDone(undefined);
  };

  return (
    <div className="section">
      <h2>Recipes</h2>
      <p className="help">
        How many ounces of each ingredient go on each size. They print on the kitchen ticket next to
        each ingredient. Type ounces like 3, .75 or 10.5; leave a box empty for no amount.
      </p>
      <p className="banner banner-info">{RECIPES_NOT_IN_DRAFT}</p>

      <SelectField label="Recipe" value={recipeKey} options={choices} onChange={choose} />

      {loadError !== undefined && (
        <div className="banner banner-error" role="alert">
          Could not load the recipes: {loadError}
          <button
            type="button"
            className="btn"
            onClick={() => {
              void load();
            }}
          >
            Try again
          </button>
        </div>
      )}
      {recipes === undefined && loadError === undefined && (
        <p className="loading">Loading the recipes from the hub…</p>
      )}

      {readOnly && <p className="banner banner-info">{RECIPES_VIEW_ONLY}</p>}

      {ready && (
        // Read only: the amounts are shown, every box and button in them is disabled.
        <fieldset className="section-panel" disabled={readOnly}>
          <h3>{recipeName}</h3>
          {recipeKey === BYO_RECIPE_KEY && (
            <p className="help">
              Dough, Pizza Sauce and Cheese are the base of every build-your-own pizza. Every other
              row is the amount of that topping when it is added.
            </p>
          )}
          {recipeKey === BYO_PAN_RECIPE_KEY && (
            <p className="help">
              The amount of each topping when it is added to a pan pizza. A topping with no amount
              here uses its Build your own amount. The base (dough, sauce, cheese) always comes from
              Build your own.
            </p>
          )}
          {sizes.length === 0 && (
            <p className="banner banner-info">This item has no sizes in the menu draft.</p>
          )}
          {gone.length > 0 && (
            <p className="banner banner-info">
              Note: amounts are stored for sizes this item does not have ({gone.join(', ')}). They
              are not shown and are removed when you save this recipe.
            </p>
          )}

          {warnings.missing.map((id) => (
            <div key={`missing-${id}`} className="banner banner-info" role="note">
              Note: {ingredientName(doc, id)} is in this pizza’s specialty recipe but has no amounts
              here.
              <button
                type="button"
                className="btn"
                aria-label={`Add a row for ${ingredientName(doc, id)}`}
                onClick={() => {
                  add(id);
                }}
              >
                Add row
              </button>
            </div>
          ))}
          {warnings.extra.map((id) => (
            <p key={`extra-${id}`} className="banner banner-info" role="note">
              Note: amounts are set for {ingredientName(doc, id)}, but this pizza’s specialty recipe
              does not include it.
            </p>
          ))}

          {work.length === 0 ? (
            <p className="help">No amounts yet for {recipeName}. Add an ingredient below.</p>
          ) : (
            <div className="table-scroll">
              <table className="grid-table recipes-table">
                <thead>
                  <tr>
                    <th scope="col">Ingredient</th>
                    {sizes.map((s) => (
                      <th key={s.sizeKey} scope="col">
                        {s.label} (oz)
                      </th>
                    ))}
                    <th scope="col">Order</th>
                  </tr>
                </thead>
                <tbody>
                  {work.map((row, index) => {
                    const name = ingredientName(doc, row.ingredientKey);
                    return (
                      <tr key={row.ingredientKey}>
                        <th scope="row">{name}</th>
                        {sizes.map((s) => (
                          <td key={s.sizeKey}>
                            <input
                              className="input recipes-amount"
                              type="text"
                              inputMode="decimal"
                              aria-label={`${name}, ${s.label}, ounces`}
                              value={row.cells[s.sizeKey] ?? ''}
                              onChange={(e) => {
                                setCell(index, s.sizeKey, e.target.value);
                              }}
                            />
                          </td>
                        ))}
                        <td>
                          <div className="recipes-order">
                            <button
                              type="button"
                              className="btn btn-icon"
                              aria-label={`Move ${name} up`}
                              disabled={index === 0}
                              onClick={() => {
                                move(index, -1);
                              }}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="btn btn-icon"
                              aria-label={`Move ${name} down`}
                              disabled={index === work.length - 1}
                              onClick={() => {
                                move(index, 1);
                              }}
                            >
                              ↓
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-small"
                              aria-label={`Remove ${name}`}
                              onClick={() => {
                                change(work.filter((_, i) => i !== index));
                              }}
                            >
                              Remove
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {!readOnly && (
            <>
              <h3>Add an ingredient</h3>
              <div className="grid-2">
                <div>
                  <SelectField
                    label="A topping from the menu"
                    value={pick}
                    options={toppingOptions}
                    blankLabel="Pick a topping"
                    onChange={setPick}
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={pick === ''}
                    onClick={() => {
                      add(pick);
                      setPick('');
                    }}
                  >
                    Add topping
                  </button>
                </div>
                <div>
                  <TextField
                    label="Or a base ingredient by name"
                    value={baseText}
                    placeholder="Dough"
                    onChange={(text) => {
                      setBaseText(text);
                      setBaseProblem(undefined);
                    }}
                  />
                  {baseProblem !== undefined && (
                    <p className="field-problem" role="alert">
                      {baseProblem}
                    </p>
                  )}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      const checked = checkBaseName(baseText, doc, work);
                      if (!checked.ok) {
                        setBaseProblem(checked.reason);
                        return;
                      }
                      add(checked.name);
                      setBaseText('');
                    }}
                  >
                    Add base ingredient
                  </button>
                </div>
              </div>

              {problems.length > 0 && (
                <div className="banner banner-error" role="alert">
                  <p>Fix these before saving:</p>
                  <ul>
                    {problems.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </div>
              )}
              {hubProblems.length > 0 && (
                <div className="banner banner-error" role="alert">
                  <p>The hub did not save this recipe:</p>
                  <ul>
                    {hubProblems.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </div>
              )}
              {conflict && (
                <div className="banner banner-error" role="alert">
                  {RECIPE_CONFLICT_TEXT}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      void reload();
                    }}
                  >
                    Reload
                  </button>
                </div>
              )}
              {saveError !== undefined && (
                <p className="banner banner-error" role="alert">
                  Not saved: {saveError}
                </p>
              )}
              {done !== undefined && (
                <p className="banner banner-ok" role="status">
                  {done}
                </p>
              )}

              <div className="recipes-actions">
                {dirty && (
                  <span className="unsaved" role="status">
                    ● Unsaved changes to {recipeName}
                  </span>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!dirty || problems.length > 0 || busy}
                  onClick={() => {
                    void save();
                  }}
                >
                  {busy ? 'Saving…' : 'Save amounts'}
                </button>
                <button type="button" className="btn" disabled={!dirty || busy} onClick={discard}>
                  Discard changes
                </button>
              </div>
            </>
          )}
        </fieldset>
      )}
    </div>
  );
}
