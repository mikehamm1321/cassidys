import { useState } from 'react';
import { slugId } from '../../model/document';
import { removeAt, replaceAt, setOpt } from '../../model/edit';
import { rowDomId } from '../../model/issues';
import { AddButton, NumberField, RowCard, TextField, Toggle } from '../fields';
import type { SectionProps } from './types';

export function CategoriesSection({ doc, onChange, issues }: SectionProps) {
  const [justAdded, setJustAdded] = useState<string | undefined>(undefined);
  const set = (i: number, next: (typeof doc.categories)[number]) => {
    onChange({ ...doc, categories: replaceAt(doc.categories, i, next) });
  };
  return (
    <div className="section">
      <h2>Categories</h2>
      <p className="help">
        The buttons down the left of the order screen. Sort order decides their order; the kitchen
        station decides which printer gets the ticket (M4).
      </p>
      {doc.categories.map((cat, i) => {
        const itemCount = doc.items.filter((it) => it.categoryId === cat.id).length;
        return (
          <RowCard
            key={cat.id}
            domId={rowDomId(`categories.${i}`)}
            title={cat.name}
            subtitle={`${itemCount} item${itemCount === 1 ? '' : 's'}${cat.active ? '' : ' · hidden'}`}
            issues={issues.forRow(`categories.${i}`)}
            defaultOpen={cat.id === justAdded}
            onRemove={() => {
              onChange({ ...doc, categories: removeAt(doc.categories, i) });
            }}
          >
            <div className="grid-3">
              <TextField
                label="Name"
                value={cat.name}
                onChange={(v) => {
                  set(i, { ...cat, name: v });
                }}
              />
              <NumberField
                label="Sort order"
                value={cat.sortOrder}
                onChange={(v) => {
                  set(i, { ...cat, sortOrder: v ?? 0 });
                }}
              />
              <TextField
                label="Kitchen station"
                value={cat.kitchenStation ?? ''}
                placeholder="make_line, fryer, cold, expo…"
                onChange={(v) => {
                  set(i, setOpt(cat, 'kitchenStation', v === '' ? undefined : v));
                }}
              />
            </div>
            <div className="toggles">
              <Toggle
                label="Shown on the menu"
                offLabel="Hidden from the menu"
                checked={cat.active}
                onChange={(v) => {
                  set(i, { ...cat, active: v });
                }}
              />
              <TextField
                label="Id"
                mono
                compact
                value={cat.id}
                onChange={(v) => {
                  set(i, { ...cat, id: v });
                }}
              />
            </div>
          </RowCard>
        );
      })}
      <AddButton
        label="Add category"
        onClick={() => {
          const id = slugId(
            'new category',
            doc.categories.map((c) => c.id),
          );
          setJustAdded(id);
          onChange({
            ...doc,
            categories: [
              ...doc.categories,
              { id, name: 'New category', sortOrder: doc.categories.length + 1, active: true },
            ],
          });
        }}
      />
    </div>
  );
}
