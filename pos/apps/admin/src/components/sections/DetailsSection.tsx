import { slugId } from '../../model/document';
import { removeAt, replaceAt, setOpt } from '../../model/edit';
import { rowDomId } from '../../model/issues';
import {
  AddButton,
  Field,
  PercentField,
  RowCard,
  SelectField,
  TextField,
  useEditorReadOnly,
} from '../fields';
import type { SectionProps } from './types';

const STATUS_OPTIONS = [
  { value: 'placeholder', label: 'Placeholder (prices not yet checked by the owner)' },
  { value: 'verified', label: 'Verified (owner has checked prices and policies)' },
];

/** Menu name, status and notes, plus the tax categories items point at. */
export function DetailsSection({ doc, onChange, issues }: SectionProps) {
  const rootIssues = issues.forRow('');
  const readOnly = useEditorReadOnly();
  return (
    <div className="section">
      <h2>Menu details</h2>
      {rootIssues.length > 0 && (
        <ul className="row-issues" role="alert">
          {rootIssues.map((i, n) => (
            <li key={n}>
              {i.path !== '' && <code>{i.path}</code>} {i.message}
            </li>
          ))}
        </ul>
      )}
      {/* Read only, the menu's own fields are disabled; the tax rows below still open. */}
      <fieldset className="section-panel" disabled={readOnly}>
        <div className="grid-2">
          <TextField
            label="Menu name"
            value={doc.name ?? ''}
            onChange={(v) => {
              onChange(setOpt(doc, 'name', v === '' ? undefined : v));
            }}
          />
          <SelectField
            label="Status"
            value={doc.status}
            options={STATUS_OPTIONS}
            onChange={(v) => {
              onChange({ ...doc, status: v === 'verified' ? 'verified' : 'placeholder' });
            }}
            hint="Mark verified only after the owner has checked every price (M2-T17)."
          />
        </div>
        <TextField
          label="Notes"
          multiline
          value={doc.notes ?? ''}
          onChange={(v) => {
            onChange(setOpt(doc, 'notes', v === '' ? undefined : v));
          }}
        />
        <Field label="Location">
          <span className="readonly-value mono">{doc.locationId}</span>
        </Field>
      </fieldset>

      <h2>Tax categories</h2>
      <p className="help">
        Each item belongs to one tax category. Rates stay 0% until the owner confirms them (Q-01).
      </p>
      {doc.taxCategories.map((tax, i) => (
        <RowCard
          key={tax.id}
          domId={rowDomId(`taxCategories.${i}`)}
          title={tax.name}
          subtitle={`${tax.id} · ${(tax.rateBps / 100).toFixed(2)}%`}
          issues={issues.forRow(`taxCategories.${i}`)}
          {...(doc.taxCategories.length > 1
            ? {
                onRemove: () => {
                  onChange({ ...doc, taxCategories: removeAt(doc.taxCategories, i) });
                },
              }
            : {})}
        >
          <div className="grid-3">
            <TextField
              label="Name"
              value={tax.name}
              onChange={(v) => {
                onChange({
                  ...doc,
                  taxCategories: replaceAt(doc.taxCategories, i, { ...tax, name: v }),
                });
              }}
            />
            <TextField
              label="Id"
              mono
              value={tax.id}
              onChange={(v) => {
                onChange({
                  ...doc,
                  taxCategories: replaceAt(doc.taxCategories, i, { ...tax, id: v }),
                });
              }}
            />
            <PercentField
              label="Tax rate"
              bps={tax.rateBps}
              onChange={(bps) => {
                onChange({
                  ...doc,
                  taxCategories: replaceAt(doc.taxCategories, i, { ...tax, rateBps: bps }),
                });
              }}
            />
          </div>
        </RowCard>
      ))}
      <AddButton
        label="Add tax category"
        onClick={() => {
          const id = slugId(
            'new tax category',
            doc.taxCategories.map((t) => t.id),
          );
          onChange({
            ...doc,
            taxCategories: [...doc.taxCategories, { id, name: 'New tax category', rateBps: 0 }],
          });
        }}
      />
    </div>
  );
}
