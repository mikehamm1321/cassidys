import { useState } from 'react';
import type { MenuModifierGroup } from '@cassidys/contracts';
import { slugId } from '../../model/document';
import { removeAt, replaceAt, toOptions } from '../../model/edit';
import { rowDomId } from '../../model/issues';
import { AddButton, MultiPick, NumberField, RowCard, TextField, Toggle } from '../fields';
import type { SectionProps } from './types';

export function ModifierGroupsSection({ doc, onChange, issues }: SectionProps) {
  const [justAdded, setJustAdded] = useState<string | undefined>(undefined);
  const modifierOptions = toOptions(doc.modifiers);
  const set = (i: number, next: MenuModifierGroup) => {
    onChange({ ...doc, modifierGroups: replaceAt(doc.modifierGroups, i, next) });
  };
  return (
    <div className="section">
      <h2>Modifier groups</h2>
      <p className="help">
        A group is one question asked when an item is rung up: Crust (pick exactly 1), Sauce,
        Toppings (any number), Bake… Attach groups to items in the Items section.
      </p>
      {doc.modifierGroups.map((group, i) => {
        const usedBy = doc.items.filter((it) => it.modifierGroupIds.includes(group.id)).length;
        const memberOptions = toOptions(
          doc.modifiers.filter((m) => group.modifierIds.includes(m.id)),
        );
        return (
          <RowCard
            key={group.id}
            domId={rowDomId(`modifierGroups.${i}`)}
            title={group.name}
            subtitle={`${group.modifierIds.length} choices · pick ${group.minSelect}–${group.maxSelect ?? 'any'} · on ${usedBy} item${usedBy === 1 ? '' : 's'}`}
            issues={issues.forRow(`modifierGroups.${i}`)}
            defaultOpen={group.id === justAdded}
            onRemove={() => {
              onChange({ ...doc, modifierGroups: removeAt(doc.modifierGroups, i) });
            }}
          >
            <div className="grid-3">
              <TextField
                label="Name"
                value={group.name}
                onChange={(v) => {
                  set(i, { ...group, name: v });
                }}
              />
              <NumberField
                label="Must pick at least"
                value={group.minSelect}
                min={0}
                onChange={(v) => {
                  set(i, { ...group, minSelect: v ?? 0 });
                }}
              />
              <NumberField
                label="May pick at most (blank = no limit)"
                value={group.maxSelect}
                min={1}
                allowBlank
                onChange={(v) => {
                  set(i, { ...group, maxSelect: v });
                }}
              />
            </div>
            <div className="toggles">
              <Toggle
                label="Choices can go on half the pizza"
                offLabel="Whole pizza only"
                checked={group.portionable}
                onChange={(v) => {
                  set(i, { ...group, portionable: v });
                }}
              />
              {group.defaultModifierIds.length > 0 && (
                <Toggle
                  label="Print the default on tickets"
                  offLabel="Print only when changed"
                  checked={group.printDefault !== false}
                  onChange={(v) => {
                    const { printDefault: _omit, ...rest } = group;
                    set(i, v ? rest : { ...rest, printDefault: false });
                  }}
                />
              )}
              <NumberField
                label="Sort order"
                compact
                value={group.sortOrder}
                onChange={(v) => {
                  set(i, { ...group, sortOrder: v ?? 0 });
                }}
              />
              <TextField
                label="Id"
                mono
                compact
                value={group.id}
                onChange={(v) => {
                  set(i, { ...group, id: v });
                }}
              />
            </div>
            <MultiPick
              label="Choices in this group"
              options={modifierOptions}
              selected={group.modifierIds}
              onChange={(ids) => {
                set(i, {
                  ...group,
                  modifierIds: ids,
                  defaultModifierIds: group.defaultModifierIds.filter((d) => ids.includes(d)),
                });
              }}
              emptyText="Add toppings & modifiers first"
            />
            <MultiPick
              label="Picked by default"
              options={memberOptions}
              selected={group.defaultModifierIds}
              onChange={(ids) => {
                set(i, { ...group, defaultModifierIds: ids });
              }}
              emptyText="Pick some choices first"
            />
          </RowCard>
        );
      })}
      <AddButton
        label="Add modifier group"
        onClick={() => {
          const id = slugId(
            'new group',
            doc.modifierGroups.map((g) => g.id),
          );
          setJustAdded(id);
          onChange({
            ...doc,
            modifierGroups: [
              ...doc.modifierGroups,
              {
                id,
                name: 'New group',
                minSelect: 0,
                maxSelect: null,
                defaultModifierIds: [],
                modifierIds: [],
                portionable: false,
                sortOrder: doc.modifierGroups.length + 1,
              },
            ],
          });
        }}
      />
    </div>
  );
}
