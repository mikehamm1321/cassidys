import { useState } from 'react';
import { TierSchema, type MenuModifier } from '@cassidys/contracts';
import { sizeKeysOf, slugId } from '../../model/document';
import { matches, removeAt, replaceAt, setOpt } from '../../model/edit';
import { rowDomId } from '../../model/issues';
import {
  AddButton,
  AliasesField,
  MoneyField,
  RowIssues,
  SearchBox,
  SelectField,
  TextField,
  useEditorReadOnly,
} from '../fields';
import type { SectionProps } from './types';

const TIER_OPTIONS = [
  { value: 'A', label: 'A · regular' },
  { value: 'B', label: 'B · premium' },
  { value: 'C', label: 'C · top tier' },
];

interface CheckProps {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}

function Check({ label, checked, onChange }: CheckProps) {
  return (
    <input
      type="checkbox"
      className="check"
      aria-label={label}
      checked={checked}
      onChange={(e) => {
        onChange(e.target.checked);
      }}
    />
  );
}

/**
 * Toppings and other modifiers as one table with the price grid: one column
 * per size key used by any item. A blank cell means "use the default price".
 */
export function ModifiersSection({ doc, onChange, issues }: SectionProps) {
  const [query, setQuery] = useState('');
  const readOnly = useEditorReadOnly();
  const sizeKeys = sizeKeysOf(doc);
  const set = (i: number, next: MenuModifier) => {
    onChange({ ...doc, modifiers: replaceAt(doc.modifiers, i, next) });
  };
  const setPrice = (i: number, m: MenuModifier, key: string, cents: number | undefined) => {
    const prices = Object.fromEntries(Object.entries(m.pricesBySize).filter(([k]) => k !== key));
    if (cents !== undefined) prices[key] = cents;
    set(i, { ...m, pricesBySize: prices });
  };
  const staleKeys = new Set(
    doc.modifiers.flatMap((m) => Object.keys(m.pricesBySize)).filter((k) => !sizeKeys.includes(k)),
  );
  const columns = [...sizeKeys, ...staleKeys];

  return (
    <div className="section section-wide">
      <h2>Toppings &amp; modifiers</h2>
      <p className="help">
        Prices by size are for a whole pizza; half portions follow the policy in Pricing policies.
        Leave a size blank to use the default price. "Topping" means it counts toward N-topping
        deals; tier decides free swaps on specialty pizzas (Q-04).
      </p>
      <SearchBox value={query} onChange={setQuery} placeholder="Find a topping or modifier" />
      {/* Read only, the search still finds; every cell is disabled. */}
      <fieldset className="section-panel" disabled={readOnly}>
        <div className="table-scroll">
          <table className="grid-table price-grid">
            <thead>
              <tr>
                <th>Name</th>
                <th>Ticket label</th>
                <th title="Other names callers use, comma separated">Other names</th>
                <th>Tier</th>
                <th>Default price</th>
                {columns.map((k) => (
                  <th key={k} className={staleKeys.has(k) ? 'stale' : ''}>
                    {k}
                    {staleKeys.has(k) && <span className="th-note">no size uses this</span>}
                  </th>
                ))}
                <th title="Can go on half the pizza">Halves</th>
                <th title="Extra / double allowed">Extra</th>
                <th title="Counts as a topping">Topping</th>
                <th>In stock</th>
                <th>Active</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {doc.modifiers.map((m, i) => {
                if (!matches(query, m.name, m.id, m.printLabel, ...m.aliases)) return null;
                const rowIssues = issues.forRow(`modifiers.${i}`);
                const rowId = rowDomId(`modifiers.${i}`);
                return [
                  <tr
                    key={m.id}
                    id={rowId}
                    data-testid={rowId}
                    className={rowIssues.length > 0 ? 'tr-issues' : ''}
                  >
                    <td>
                      <TextField
                        label={`${m.name} name`}
                        compact
                        value={m.name}
                        onChange={(v) => {
                          set(i, { ...m, name: v });
                        }}
                      />
                      <span className="mono muted">{m.id}</span>
                    </td>
                    <td>
                      <TextField
                        label={`${m.name} ticket label`}
                        compact
                        value={m.printLabel ?? ''}
                        placeholder={m.name.toUpperCase().slice(0, 10)}
                        onChange={(v) => {
                          set(i, setOpt(m, 'printLabel', v === '' ? undefined : v));
                        }}
                      />
                    </td>
                    <td>
                      <AliasesField
                        label={`${m.name} other names`}
                        compact
                        value={m.aliases}
                        onChange={(aliases) => {
                          set(i, { ...m, aliases });
                        }}
                      />
                    </td>
                    <td>
                      <SelectField
                        label={`${m.name} tier`}
                        compact
                        value={m.tier}
                        options={TIER_OPTIONS}
                        onChange={(v) => {
                          const parsed = TierSchema.safeParse(v);
                          if (parsed.success) set(i, { ...m, tier: parsed.data });
                        }}
                      />
                    </td>
                    <td>
                      <MoneyField
                        label={`${m.name} default price`}
                        compact
                        cents={m.defaultPriceCents}
                        onChange={(c) => {
                          set(i, { ...m, defaultPriceCents: c ?? 0 });
                        }}
                      />
                    </td>
                    {columns.map((k) => (
                      <td key={k}>
                        <MoneyField
                          label={`${m.name} ${k} price`}
                          compact
                          allowBlank
                          placeholder="default"
                          cents={m.pricesBySize[k]}
                          onChange={(c) => {
                            setPrice(i, m, k, c);
                          }}
                        />
                      </td>
                    ))}
                    <td>
                      <Check
                        label={`${m.name} can go on half`}
                        checked={m.allowsPortions}
                        onChange={(v) => {
                          set(i, { ...m, allowsPortions: v });
                        }}
                      />
                    </td>
                    <td>
                      <Check
                        label={`${m.name} allows extra`}
                        checked={m.allowsExtra}
                        onChange={(v) => {
                          set(i, { ...m, allowsExtra: v });
                        }}
                      />
                    </td>
                    <td>
                      <Check
                        label={`${m.name} counts as a topping`}
                        checked={m.countsAsTopping}
                        onChange={(v) => {
                          set(i, { ...m, countsAsTopping: v });
                        }}
                      />
                    </td>
                    <td>
                      <Check
                        label={`${m.name} in stock`}
                        checked={m.available}
                        onChange={(v) => {
                          set(i, { ...m, available: v });
                        }}
                      />
                    </td>
                    <td>
                      <Check
                        label={`${m.name} active`}
                        checked={m.active}
                        onChange={(v) => {
                          set(i, { ...m, active: v });
                        }}
                      />
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-danger btn-small"
                        aria-label={`Remove ${m.name}`}
                        onClick={() => {
                          onChange({ ...doc, modifiers: removeAt(doc.modifiers, i) });
                        }}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>,
                  rowIssues.length > 0 ? (
                    <tr key={`${m.id}-issues`} className="tr-issue-row">
                      <td colSpan={columns.length + 10}>
                        <RowIssues issues={rowIssues} />
                      </td>
                    </tr>
                  ) : null,
                ];
              })}
            </tbody>
          </table>
        </div>
      </fieldset>
      <AddButton
        label="Add topping or modifier"
        onClick={() => {
          const id = slugId(
            'new topping',
            doc.modifiers.map((m) => m.id),
          );
          onChange({
            ...doc,
            modifiers: [
              ...doc.modifiers,
              {
                id,
                name: 'New topping',
                aliases: [],
                pricesBySize: {},
                defaultPriceCents: 0,
                allowsPortions: true,
                allowsExtra: true,
                countsAsTopping: true,
                tier: 'A',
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
