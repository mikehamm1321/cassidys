import { useState } from 'react';
import type { AutoDispatchSetting, AutoDispatchSettingsInput } from '@cassidys/contracts';
import { saveAutoDispatch } from '../../api/store-settings';
import { useUnsavedWork } from '../../state/unsaved';
import { Field, Toggle } from '../fields';
import { SettingsChanged, sameDraft } from './SettingsChanged';
import { useSectionSave } from './useSectionSave';

type Key = Exclude<keyof AutoDispatchSettingsInput, 'enabled' | 'expectedRevision'>;
type Draft = Record<Key, string> & { enabled: boolean };
type Problems = Partial<Record<Key, string>>;

/** Each number, its label and the whole numbers the hub takes (`AutoDispatchSettingsSchema`). */
const FIELDS: { key: Key; label: string; help: string; min: number; max: number }[] = [
  {
    key: 'kitchenMinutes',
    label: 'Minutes the kitchen takes to make an order',
    help: 'An order nobody has marked Ready counts as up after this long, so a driver is still given it.',
    min: 1,
    max: 120,
  },
  {
    key: 'averageSpeedKmh',
    label: 'Driving speed, km/h in a straight line',
    help: 'Used to check that sharing a run does not make a delivery late. 30 is about 19 mph.',
    min: 5,
    max: 100,
  },
  {
    key: 'minutesPerStop',
    label: 'Minutes at each door',
    help: 'Parking, walking up and handing over.',
    min: 0,
    max: 30,
  },
];

function draftFrom(settings: AutoDispatchSetting): Draft {
  const v = settings.value;
  return {
    enabled: v.enabled,
    kitchenMinutes: String(v.kitchenMinutes),
    averageSpeedKmh: String(v.averageSpeedKmh),
    minutesPerStop: String(v.minutesPerStop),
  };
}

/** The draft as the hub takes it, or what is wrong with it, field by field. */
export function checkAutoDispatchDraft(
  draft: Draft,
): { ok: true; value: AutoDispatchSettingsInput } | { ok: false; problems: Problems } {
  const problems: Problems = {};
  const numbers: Partial<Record<Key, number>> = {};
  for (const { key, min, max } of FIELDS) {
    const text = draft[key].trim();
    if (!/^\d+$/.test(text)) problems[key] = 'Enter a whole number';
    else if (Number(text) < min || Number(text) > max)
      problems[key] = `From ${String(min)} to ${String(max)}`;
    else numbers[key] = Number(text);
  }
  if (Object.keys(problems).length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: { enabled: draft.enabled, ...(numbers as Record<Key, number>) },
  };
}

/**
 * Automatic delivery assignment (DELIVERY_RUN_MANAGE): whether the hub hands runs to the
 * drivers waiting at the shop, and the three numbers it judges timing with. How many orders
 * ride together and how far apart is the route suggestion section above: the two share it.
 */
export function AutoDispatchSection({ settings }: { settings: AutoDispatchSetting }) {
  // What the form was filled from (its revision goes with the save).
  const [loaded, setLoaded] = useState(settings);
  const [draft, setDraft] = useState(() => draftFrom(settings));
  const [problems, setProblems] = useState<Problems>({});
  const saving = useSectionSave('autoDispatch', saveAutoDispatch, (next) => {
    setLoaded(next);
    setDraft(draftFrom(next));
    setProblems({});
  });
  useUnsavedWork(
    sameDraft(draft, draftFrom(loaded)) ? undefined : 'the automatic assignment settings',
  );

  const save = () => {
    if (saving.isBusy()) return;
    saving.reset();
    const checked = checkAutoDispatchDraft(draft);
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
      aria-labelledby="settings-auto-dispatch-title"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <h3 id="settings-auto-dispatch-title">Automatic delivery assignment</h3>
      <p className="help">
        The hub gives each delivery to a driver waiting at the shop, the one back longest first, and
        puts orders that lie the same way on one run. The run shows on the driver&apos;s phone and
        on the Dispatch board, where a manager can change any of it. How many orders ride together,
        how far apart and how long food waits for a partner are the route suggestion numbers above.
      </p>
      {settings.source === 'UNREADABLE' && (
        <div className="banner banner-error" role="alert">
          The saved setting could not be read, so nothing is assigned automatically. The defaults
          are shown: press Save to fix it.
        </div>
      )}
      {settings.source === 'DEFAULT' && (
        <p className="muted">Not saved yet: these are the defaults.</p>
      )}
      <div className="toggles">
        <Toggle
          label="Assign deliveries to drivers automatically"
          offLabel="Automatic assignment off"
          checked={draft.enabled}
          onChange={(enabled) => {
            setDraft({ ...draft, enabled });
            saving.clearSaved();
          }}
        />
      </div>
      <div className="toggles">
        {FIELDS.map(({ key, label, help }) => (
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
            <span className="help">{help}</span>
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
          Saved. The hub uses it from the next delivery on.
        </div>
      )}
      <button type="submit" className="btn btn-primary" disabled={saving.busy || saving.changed}>
        {saving.busy ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}
