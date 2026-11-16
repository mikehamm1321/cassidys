import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { StaffingSetting, StaffingSettingsInput } from '@cassidys/contracts';
import { saveStaffing } from '../../api/store-settings';
import { useUnsavedWork } from '../../state/unsaved';
import { Field } from '../fields';
import { SettingsChanged, sameDraft } from './SettingsChanged';
import { useSectionSave } from './useSectionSave';

type Key = Exclude<keyof StaffingSettingsInput, 'expectedRevision'>;
type Draft = Record<Key, string>;
type Problems = Partial<Record<Key, string>>;

/** Each field, its label and the whole numbers the hub takes (`StaffingSettingsSchema`). */
const FIELDS: { key: Key; label: string; min: number; max: number }[] = [
  { key: 'ordersPerPersonHour', label: 'Orders one person handles in an hour', min: 1, max: 100 },
  { key: 'minimumStaff', label: 'Fewest people while open', min: 0, max: 20 },
  { key: 'weeksOfHistory', label: 'Weeks of history', min: 1, max: 26 },
];

function draftFrom(settings: StaffingSetting): Draft {
  const v = settings.value;
  return {
    ordersPerPersonHour: String(v.ordersPerPersonHour),
    minimumStaff: String(v.minimumStaff),
    weeksOfHistory: String(v.weeksOfHistory),
  };
}

/** The draft as the hub takes it, or what is wrong with it, field by field. */
export function checkStaffingDraft(
  draft: Draft,
): { ok: true; value: StaffingSettingsInput } | { ok: false; problems: Problems } {
  const problems: Problems = {};
  const value: Partial<StaffingSettingsInput> = {};
  for (const { key, min, max } of FIELDS) {
    const text = draft[key].trim();
    if (!/^\d+$/.test(text)) problems[key] = 'Enter a whole number';
    else if (Number(text) < min || Number(text) > max)
      problems[key] = `From ${String(min)} to ${String(max)}`;
    else value[key] = Number(text);
  }
  if (Object.keys(problems).length > 0) return { ok: false, problems };
  return { ok: true, value: value as StaffingSettingsInput };
}

/** The numbers the Schedule tab's staffing suggestions are worked out with (M9-T11; TIME_MANAGE). */
export function StaffingSection({ settings }: { settings: StaffingSetting }) {
  // What the form was filled from: its revision goes with the save, and what is typed is
  // compared with it (typed and put back is not a change).
  const [loaded, setLoaded] = useState(settings);
  const [draft, setDraft] = useState(() => draftFrom(settings));
  const [problems, setProblems] = useState<Problems>({});
  const client = useQueryClient();
  const saving = useSectionSave('staffing', saveStaffing, (next) => {
    setLoaded(next);
    setDraft(draftFrom(next));
    setProblems({});
    // The Schedule tab's panel (StaffingSuggestions) asks again with the new numbers.
    void client.invalidateQueries({
      predicate: (q) => q.queryKey[0] === 'shift-plan' && q.queryKey[2] === 'staffing',
    });
  });
  useUnsavedWork(sameDraft(draft, draftFrom(loaded)) ? undefined : 'the staffing settings');

  const save = () => {
    if (saving.isBusy()) return;
    saving.reset();
    const checked = checkStaffingDraft(draft);
    if (!checked.ok) {
      setProblems(checked.problems);
      return;
    }
    setProblems({});
    saving.save(checked.value, loaded.revision);
  };

  return (
    <form
      className="section"
      aria-labelledby="settings-staffing-title"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <h3 id="settings-staffing-title">Staffing suggestions</h3>
      <p className="help">
        The Schedule tab&apos;s staffing panel uses these to suggest how many people each hour
        needs, from the same weekday in past weeks; it never adds or changes a shift.
      </p>
      {settings.source === 'UNREADABLE' && (
        <div className="banner banner-error" role="alert">
          The saved setting could not be read, so the Schedule tab uses the defaults. The defaults
          are shown: press Save to fix it.
        </div>
      )}
      {settings.source === 'DEFAULT' && (
        <p className="muted">Not saved yet: these are the defaults.</p>
      )}
      <div className="toggles">
        {FIELDS.map(({ key, label }) => (
          <Field key={key} label={label} error={problems[key]}>
            <input
              className="input input-number"
              type="text"
              inputMode="numeric"
              // Named by the label alone, so a problem shown under it does not rename the field.
              aria-label={label}
              value={draft[key]}
              onChange={(e) => {
                setDraft({ ...draft, [key]: e.target.value });
                saving.clearSaved();
              }}
            />
          </Field>
        ))}
      </div>
      {saving.error !== undefined && (
        <div className="banner banner-error" role="alert">
          Not saved. {saving.error}
        </div>
      )}
      {saving.changed && <SettingsChanged busy={saving.busy} onReload={saving.reload} />}
      {saving.saved && (
        <div className="banner banner-ok" role="status">
          Saved. The Schedule tab&apos;s staffing panel uses it from now on.
        </div>
      )}
      <button type="submit" className="btn btn-primary" disabled={saving.busy || saving.changed}>
        {saving.busy ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}
