import { useState } from 'react';
import { ChannelSchema, DayOfWeekSchema, type MenuCombo } from '@cassidys/contracts';
import { sizeKeysOf, slugId } from '../../model/document';
import {
  enumOptions,
  listOrUndefined,
  removeAt,
  replaceAt,
  setOpt,
  toOptions,
} from '../../model/edit';
import { rowDomId } from '../../model/issues';
import { enumLabel } from '../../model/labels';
import { dollars } from '../../model/money';
import {
  AddButton,
  MoneyField,
  MultiPick,
  NumberField,
  RowCard,
  SelectField,
  TextField,
  Toggle,
} from '../fields';
import type { SectionProps } from './types';

type Slot = MenuCombo['slots'][number];
type Upgrade = Slot['upgrades'][number];

const CHANNEL_OPTIONS = enumOptions(ChannelSchema.options, enumLabel);
const DAY_OPTIONS = enumOptions(DayOfWeekSchema.options, (d) => d);

export function CombosSection({ doc, onChange, issues }: SectionProps) {
  const [justAdded, setJustAdded] = useState<string | undefined>(undefined);
  const itemOptions = toOptions(doc.items);
  const categoryOptions = toOptions(doc.categories);
  const sizeOptions = sizeKeysOf(doc).map((k) => ({ value: k, label: k }));
  const set = (i: number, next: MenuCombo) => {
    onChange({ ...doc, combos: replaceAt(doc.combos, i, next) });
  };

  return (
    <div className="section">
      <h2>Combos</h2>
      <p className="help">
        A combo is a bundle price with slots ("Large 1-topping pizza", "2-liter"). Each slot says
        which items or categories may fill it, which sizes, how many toppings are included, and any
        upcharges.
      </p>
      {doc.combos.map((combo, i) => (
        <RowCard
          key={combo.id}
          domId={rowDomId(`combos.${i}`)}
          title={combo.name}
          subtitle={`${dollars(combo.priceCents)} · ${combo.slots.length} slot${combo.slots.length === 1 ? '' : 's'}${combo.active ? '' : ' · hidden'}`}
          issues={issues.forRow(`combos.${i}`)}
          defaultOpen={combo.id === justAdded}
          onRemove={() => {
            onChange({ ...doc, combos: removeAt(doc.combos, i) });
          }}
        >
          <div className="grid-3">
            <TextField
              label="Name"
              value={combo.name}
              onChange={(v) => {
                set(i, { ...combo, name: v });
              }}
            />
            <MoneyField
              label="Bundle price"
              cents={combo.priceCents}
              onChange={(c) => {
                set(i, { ...combo, priceCents: c ?? 0 });
              }}
            />
            <TextField
              label="Id"
              mono
              value={combo.id}
              onChange={(v) => {
                set(i, { ...combo, id: v });
              }}
            />
          </div>
          <div className="toggles">
            <Toggle
              label="On the menu"
              offLabel="Hidden from the menu"
              checked={combo.active}
              onChange={(v) => {
                set(i, { ...combo, active: v });
              }}
            />
            <Toggle
              label="Suggest it when a cart qualifies"
              offLabel="Never suggest automatically"
              checked={combo.autoSuggest}
              onChange={(v) => {
                set(i, { ...combo, autoSuggest: v });
              }}
            />
          </div>
          <div className="grid-2">
            <MultiPick
              label="Channels (none = all)"
              options={CHANNEL_OPTIONS}
              selected={combo.channels ?? []}
              onChange={(ids) => {
                set(
                  i,
                  setOpt(
                    combo,
                    'channels',
                    listOrUndefined(ids as NonNullable<MenuCombo['channels']>),
                  ),
                );
              }}
            />
            <MultiPick
              label="Days (none = every day)"
              options={DAY_OPTIONS}
              selected={combo.days ?? []}
              onChange={(ids) => {
                set(
                  i,
                  setOpt(combo, 'days', listOrUndefined(ids as NonNullable<MenuCombo['days']>)),
                );
              }}
            />
            <TextField
              label="From (HH:MM, blank = open)"
              value={combo.startTime ?? ''}
              placeholder="11:00"
              onChange={(v) => {
                set(i, setOpt(combo, 'startTime', v === '' ? undefined : v));
              }}
            />
            <TextField
              label="Until (HH:MM, blank = close)"
              value={combo.endTime ?? ''}
              placeholder="14:00"
              onChange={(v) => {
                set(i, setOpt(combo, 'endTime', v === '' ? undefined : v));
              }}
            />
          </div>

          <h3>Slots</h3>
          {combo.slots.map((slot, j) => {
            const setSlot = (next: Slot) => {
              set(i, { ...combo, slots: replaceAt(combo.slots, j, next) });
            };
            return (
              <div key={slot.id} className="sub-card" id={rowDomId(`combos.${i}.slots.${j}`)}>
                <div className="sub-card-head">
                  <strong>Slot {j + 1}</strong>
                  {combo.slots.length > 1 && (
                    <button
                      type="button"
                      className="btn btn-danger btn-small"
                      onClick={() => {
                        set(i, { ...combo, slots: removeAt(combo.slots, j) });
                      }}
                    >
                      Remove slot
                    </button>
                  )}
                </div>
                <div className="grid-3">
                  <TextField
                    label="Slot name"
                    value={slot.name}
                    onChange={(v) => {
                      setSlot({ ...slot, name: v });
                    }}
                  />
                  <NumberField
                    label="Toppings included free"
                    value={slot.includedToppingCount}
                    min={0}
                    onChange={(v) => {
                      setSlot({ ...slot, includedToppingCount: v ?? 0 });
                    }}
                  />
                  <TextField
                    label="Slot id"
                    mono
                    value={slot.id}
                    onChange={(v) => {
                      setSlot({ ...slot, id: v });
                    }}
                  />
                  {/* Wave 21: "Single serving salad" for the Salad in a lunch special. */}
                  <TextField
                    label="Name on tickets (optional)"
                    hint="Empty: the item's own name"
                    value={slot.lineName ?? ''}
                    onChange={(v) => {
                      const { lineName: _old, ...rest } = slot;
                      setSlot(v.trim() === '' ? rest : { ...rest, lineName: v });
                    }}
                  />
                </div>
                <MultiPick
                  label="Eligible items"
                  options={itemOptions}
                  selected={slot.eligibleItemIds}
                  onChange={(ids) => {
                    setSlot({ ...slot, eligibleItemIds: ids });
                  }}
                />
                <MultiPick
                  label="Eligible categories (any item in them)"
                  options={categoryOptions}
                  selected={slot.eligibleCategoryIds}
                  onChange={(ids) => {
                    setSlot({ ...slot, eligibleCategoryIds: ids });
                  }}
                />
                <MultiPick
                  label="Sizes allowed (none = any size)"
                  options={sizeOptions}
                  selected={slot.sizeKeys ?? []}
                  onChange={(ids) => {
                    setSlot(setOpt(slot, 'sizeKeys', listOrUndefined(ids)));
                  }}
                />
                <h4>Upcharges</h4>
                {slot.upgrades.map((up, k) => {
                  const setUpgrade = (next: Upgrade) => {
                    setSlot({ ...slot, upgrades: replaceAt(slot.upgrades, k, next) });
                  };
                  return (
                    <div key={k} className="upgrade-row">
                      <SelectField
                        label="Item"
                        compact
                        value={up.itemId ?? ''}
                        options={itemOptions}
                        blankLabel="Any item"
                        onChange={(v) => {
                          setUpgrade(setOpt(up, 'itemId', v === '' ? undefined : v));
                        }}
                      />
                      <SelectField
                        label="Category"
                        compact
                        value={up.categoryId ?? ''}
                        options={categoryOptions}
                        blankLabel="Any category"
                        onChange={(v) => {
                          setUpgrade(setOpt(up, 'categoryId', v === '' ? undefined : v));
                        }}
                      />
                      <SelectField
                        label="Size"
                        compact
                        value={up.sizeKey ?? ''}
                        options={sizeOptions}
                        blankLabel="Any size"
                        onChange={(v) => {
                          setUpgrade(setOpt(up, 'sizeKey', v === '' ? undefined : v));
                        }}
                      />
                      <MoneyField
                        label={`Slot ${j + 1} upcharge ${k + 1}`}
                        compact
                        cents={up.extraCents}
                        onChange={(c) => {
                          setUpgrade({ ...up, extraCents: c ?? 0 });
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-danger btn-small"
                        onClick={() => {
                          setSlot({ ...slot, upgrades: removeAt(slot.upgrades, k) });
                        }}
                      >
                        Remove
                      </button>
                    </div>
                  );
                })}
                <AddButton
                  label="Add upcharge"
                  onClick={() => {
                    setSlot({ ...slot, upgrades: [...slot.upgrades, { extraCents: 0 }] });
                  }}
                />
              </div>
            );
          })}
          <AddButton
            label="Add slot"
            onClick={() => {
              const id = slugId(
                `slot ${combo.slots.length + 1}`,
                combo.slots.map((s) => s.id),
              );
              set(i, {
                ...combo,
                slots: [
                  ...combo.slots,
                  {
                    id,
                    name: 'New slot',
                    eligibleItemIds: [],
                    eligibleCategoryIds: [],
                    includedToppingCount: 0,
                    upgrades: [],
                  },
                ],
              });
            }}
          />
        </RowCard>
      ))}
      <AddButton
        label="Add combo"
        onClick={() => {
          const id = slugId(
            'new combo',
            doc.combos.map((c) => c.id),
          );
          setJustAdded(id);
          onChange({
            ...doc,
            combos: [
              ...doc.combos,
              {
                id,
                name: 'New combo',
                priceCents: 0,
                slots: [
                  {
                    id: 'slot_1',
                    name: 'Slot 1',
                    eligibleItemIds: [],
                    eligibleCategoryIds: [],
                    includedToppingCount: 0,
                    upgrades: [],
                  },
                ],
                autoSuggest: true,
                active: true,
              },
            ],
          });
        }}
      />
    </div>
  );
}
