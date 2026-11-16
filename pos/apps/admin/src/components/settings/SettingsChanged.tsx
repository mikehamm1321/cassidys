import { SETTINGS_CHANGED_TEXT } from './useSectionSave';

/** The hub refused a save as stale: say so, and offer to load the other person's change. */
export function SettingsChanged({ busy, onReload }: { busy: boolean; onReload: () => void }) {
  return (
    <div className="banner banner-error" role="alert">
      {SETTINGS_CHANGED_TEXT}{' '}
      <button type="button" className="btn" disabled={busy} onClick={onReload}>
        Reload
      </button>
    </div>
  );
}

/** Two drafts are the same when every field holds the same text (so typed and put back is not a change). */
export function sameDraft<T extends object>(a: T, b: T): boolean {
  const keys = Object.keys(a) as (keyof T)[];
  return keys.length === Object.keys(b).length && keys.every((k) => Object.is(a[k], b[k]));
}
