import { useState } from 'react';
import { ChannelSchema, type MenuItem, type MenuVariant } from '@cassidys/contracts';
import { IdHistory, freshId, nameOf, sizeKeysOf } from '../../model/document';
import {
  enumOptions,
  listOrUndefined,
  matches,
  removeAt,
  replaceAt,
  setOpt,
  toOptions,
} from '../../model/edit';
import { IssueIndex, rowDomId } from '../../model/issues';
import { sizePriceIssues } from '../../model/publish-checks';
import { enumLabel } from '../../model/labels';
import { dollars } from '../../model/money';
import {
  AddButton,
  AliasesField,
  IdField,
  MoneyField,
  MultiPick,
  NumberField,
  RowCard,
  SearchBox,
  SelectField,
  TextField,
  Toggle,
} from '../fields';
import type { SectionProps } from './types';

const KIND_OPTIONS = [
  { value: 'PIZZA', label: 'Pizza (sizes, toppings by half, recipe)' },
  { value: 'STANDARD', label: 'Standard item' },
];
const CHANNEL_OPTIONS = enumOptions(ChannelSchema.options, enumLabel);

function priceSummary(item: MenuItem): string {
  const prices = item.variants.map((v) => v.priceCents);
  if (prices.length === 0) return 'no sizes';
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  return lo === hi ? dollars(lo) : `${dollars(lo)} – ${dollars(hi)}`;
}

const NO_HISTORY = new IdHistory(undefined, undefined);

export const ID_USED_BEFORE =
  'That id was used before. Pick another: kitchen recipes and the ProfitPlus export are kept by id, so a reused id would give this item another food’s recipe.';

export function ItemsSection({
  doc,
  onChange,
  issues,
  onEditAmounts,
  ids = NO_HISTORY,
}: SectionProps & {
  onEditAmounts?: (itemId: string) => void;
  /** Which ids are on the live menu (fixed) or were used before (never handed out again). */
  ids?: IdHistory;
}) {
  const [query, setQuery] = useState('');
  const [justAdded, setJustAdded] = useState<string | undefined>(undefined);
  const categoryOptions = toOptions(doc.categories);
  const taxOptions = toOptions(doc.taxCategories);
  const groupOptions = toOptions(doc.modifierGroups);
  const knownSizeKeys = sizeKeysOf(doc);
  // Shown under the sizes as soon as a size lacks topping prices; Publish waits for them.
  const priceIssues = new IssueIndex(sizePriceIssues(doc));

  const setItem = (i: number, next: MenuItem) => {
    onChange({ ...doc, items: replaceAt(doc.items, i, next) });
  };

  return (
    <div className="section">
      <h2>Items &amp; sizes</h2>
      <p className="help">
        Every item needs at least one size. Prices are per size, in dollars. Use the stock switch to
        86 an item for the day without taking it off the menu.
      </p>
      <SearchBox value={query} onChange={setQuery} placeholder="Find an item" />
      {doc.items.map((item, i) => {
        if (!matches(query, item.name, item.id, nameOf(doc.categories, item.categoryId)))
          return null;
        const rowIssues = issues.forRow(`items.${i}`);
        const missingPrices = priceIssues.forRow(`items.${i}`);
        const groupsOfItem = doc.modifierGroups.filter((g) => item.modifierGroupIds.includes(g.id));
        const recipeOptions = toOptions(
          doc.modifiers.filter((m) => groupsOfItem.some((g) => g.modifierIds.includes(m.id))),
        );
        const flags = [
          item.available ? undefined : "86'd",
          item.active ? undefined : 'hidden',
        ].filter((f): f is string => f !== undefined);
        return (
          <RowCard
            key={item.id}
            domId={rowDomId(`items.${i}`)}
            title={item.name}
            subtitle={`${nameOf(doc.categories, item.categoryId)} · ${priceSummary(item)}${flags.length > 0 ? ` · ${flags.join(', ')}` : ''}`}
            issues={rowIssues}
            defaultOpen={item.id === justAdded}
            onRemove={() => {
              onChange({ ...doc, items: removeAt(doc.items, i) });
            }}
          >
            <div className="toggles">
              <Toggle
                label="In stock"
                offLabel="Out of stock (86'd today)"
                checked={item.available}
                onChange={(v) => {
                  setItem(i, { ...item, available: v });
                }}
              />
              <Toggle
                label="On the menu"
                offLabel="Hidden from the menu"
                checked={item.active}
                onChange={(v) => {
                  setItem(i, { ...item, active: v });
                }}
              />
            </div>
            <div className="grid-2">
              <TextField
                label="Name"
                value={item.name}
                onChange={(v) => {
                  setItem(i, { ...item, name: v });
                }}
              />
              <SelectField
                label="Category"
                value={item.categoryId}
                options={categoryOptions}
                blankLabel="Pick a category"
                onChange={(v) => {
                  setItem(i, { ...item, categoryId: v });
                }}
              />
              <SelectField
                label="Kind"
                value={item.kind}
                options={KIND_OPTIONS}
                onChange={(v) => {
                  const kind = v === 'PIZZA' ? 'PIZZA' : 'STANDARD';
                  setItem(
                    i,
                    kind === 'PIZZA'
                      ? { ...item, kind }
                      : setOpt({ ...item, kind }, 'recipe', undefined),
                  );
                }}
              />
              <SelectField
                label="Tax category"
                value={item.taxCategoryId}
                options={taxOptions}
                blankLabel="Pick a tax category"
                onChange={(v) => {
                  setItem(i, { ...item, taxCategoryId: v });
                }}
              />
            </div>
            <TextField
              label="Description (shown online and to the AI phone agent)"
              multiline
              value={item.description ?? ''}
              onChange={(v) => {
                setItem(i, setOpt(item, 'description', v === '' ? undefined : v));
              }}
            />
            <AliasesField
              label="Other names callers use (comma separated)"
              hint="The AI phone agent and search match these too; each may name only one item."
              value={item.aliases}
              onChange={(aliases) => {
                setItem(i, { ...item, aliases });
              }}
            />

            <h3>Sizes and prices</h3>
            <table className="grid-table">
              <thead>
                <tr>
                  <th>Size name</th>
                  <th>Size key</th>
                  <th>Price</th>
                  <th>In stock</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {item.variants.map((variant, j) => {
                  const setVariant = (next: MenuVariant) => {
                    setItem(i, { ...item, variants: replaceAt(item.variants, j, next) });
                  };
                  return (
                    <tr key={j}>
                      <td>
                        <TextField
                          label={`${item.name} size ${j + 1} name`}
                          compact
                          value={variant.name}
                          onChange={(v) => {
                            setVariant({ ...variant, name: v });
                          }}
                        />
                      </td>
                      <td>
                        <TextField
                          label={`${item.name} size ${j + 1} key`}
                          compact
                          mono
                          value={variant.sizeKey}
                          readOnly={ids.sizeFixed(item.id, variant.id)}
                          placeholder={knownSizeKeys.join(', ')}
                          onChange={(v) => {
                            // A new size's id follows its key, unless this item has that id on
                            // the live menu or in another size (then it keeps the id it has).
                            const used = ids.sizeIdsLive(item.id);
                            for (const o of item.variants) if (o !== variant) used.add(o.id);
                            setVariant({
                              ...variant,
                              sizeKey: v,
                              id: used.has(v) ? variant.id : v,
                            });
                          }}
                        />
                      </td>
                      <td>
                        <MoneyField
                          label={`${item.name} ${variant.name} price`}
                          compact
                          cents={variant.priceCents}
                          onChange={(c) => {
                            setVariant({ ...variant, priceCents: c ?? 0 });
                          }}
                        />
                      </td>
                      <td>
                        {/* Q-80: a size 86'd today; absent means in stock, so "back" drops it. */}
                        <Toggle
                          label={`${item.name} ${variant.name} in stock`}
                          offLabel="Sold out"
                          checked={variant.available !== false}
                          onChange={(on) => {
                            // Set here on purpose: the one-tap mark goes, so "back in
                            // stock" at the counter leaves this one as it is (R-89).
                            const { available: _flag, soldOutByTap: _mark, ...rest } = variant;
                            setVariant(on ? rest : { ...rest, available: false });
                          }}
                        />
                      </td>
                      <td>
                        {item.variants.length > 1 && (
                          <button
                            type="button"
                            className="btn btn-danger btn-small"
                            onClick={() => {
                              setItem(i, { ...item, variants: removeAt(item.variants, j) });
                            }}
                          >
                            Remove
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {missingPrices.map((p) => (
              <p key={p.path} className="field-problem">
                {p.message}
              </p>
            ))}
            <AddButton
              label="Add size"
              onClick={() => {
                const taken = ids.sizeIdsUsed(item.id);
                for (const v of item.variants) {
                  taken.add(v.id);
                  taken.add(v.sizeKey);
                }
                const key = freshId('size', taken);
                setItem(i, {
                  ...item,
                  variants: [
                    ...item.variants,
                    {
                      id: key,
                      sizeKey: key,
                      name: 'New size',
                      allowsSections: true,
                      priceCents: 0,
                      sortOrder: item.variants.length + 1,
                    },
                  ],
                });
              }}
            />

            <MultiPick
              label="Modifier groups (what the cashier is asked when ringing it up)"
              options={groupOptions}
              selected={item.modifierGroupIds}
              onChange={(ids) => {
                setItem(i, { ...item, modifierGroupIds: ids });
              }}
              emptyText="Create modifier groups first"
            />
            {item.kind === 'PIZZA' && (
              <MultiPick
                label="Specialty recipe: toppings included in the price"
                options={recipeOptions}
                selected={item.recipe?.includedModifierIds ?? []}
                onChange={(ids) => {
                  setItem(
                    i,
                    setOpt(
                      item,
                      'recipe',
                      ids.length === 0 ? undefined : { includedModifierIds: ids },
                    ),
                  );
                }}
                hint="Leave empty for a build-your-own pizza. Only toppings from this item's groups can be picked."
                emptyText="Attach a toppings group first"
              />
            )}
            {item.kind === 'PIZZA' && onEditAmounts !== undefined && (
              // Wave 15: the ounces live in Recipes, saved straight to the hub.
              <button
                type="button"
                className="btn"
                aria-label={`Edit amounts for ${item.name}`}
                onClick={() => {
                  onEditAmounts(item.id);
                }}
              >
                Edit amounts
              </button>
            )}
            <div className="grid-2">
              <MultiPick
                label="Channels"
                options={CHANNEL_OPTIONS}
                selected={item.channels ?? []}
                onChange={(ids) => {
                  setItem(
                    i,
                    setOpt(
                      item,
                      'channels',
                      listOrUndefined(ids as NonNullable<MenuItem['channels']>),
                    ),
                  );
                }}
                hint="Nothing picked = available everywhere."
              />
              <div className="grid-2">
                <NumberField
                  label="Sort order"
                  value={item.sortOrder}
                  onChange={(v) => {
                    setItem(i, { ...item, sortOrder: v ?? 0 });
                  }}
                />
                <IdField
                  label="Id"
                  value={item.id}
                  fixed={ids.itemFixed(item.id)}
                  refuse={(v) => {
                    const used = ids.itemIdsLive();
                    doc.items.forEach((other, n) => {
                      if (n !== i) used.add(other.id);
                    });
                    return used.has(v) ? ID_USED_BEFORE : undefined;
                  }}
                  onChange={(v) => {
                    setItem(i, { ...item, id: v });
                  }}
                />
              </div>
            </div>
          </RowCard>
        );
      })}
      <AddButton
        label="Add item"
        onClick={() => {
          // Always with a suffix: every earlier "Add item" made `new_item`, and older menu
          // versions (not loaded here) may hold it.
          const id = freshId('new item', [...ids.itemIdsUsed(), ...doc.items.map((it) => it.id)], {
            plainAllowed: false,
          });
          setJustAdded(id);
          onChange({
            ...doc,
            items: [
              ...doc.items,
              {
                id,
                categoryId: doc.categories[0]?.id ?? '',
                name: 'New item',
                aliases: [],
                kind: 'STANDARD',
                taxCategoryId: doc.taxCategories[0]?.id ?? '',
                variants: [
                  {
                    id: 'regular',
                    sizeKey: 'regular',
                    name: 'Regular',
                    priceCents: 0,
                    allowsSections: true,
                    sortOrder: 1,
                  },
                ],
                modifierGroupIds: [],
                sortOrder: doc.items.length + 1,
                active: true,
                available: true,
              },
            ],
          });
        }}
      />
    </div>
  );
}
