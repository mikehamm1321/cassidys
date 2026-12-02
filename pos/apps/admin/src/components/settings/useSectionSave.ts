import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { SETTINGS_CHANGED, type StoreSettings } from '@cassidys/contracts';
import { ApiError } from '../../api/menu-admin';
import { getStoreSettings, STORE_SETTINGS_QUERY_KEY } from '../../api/store-settings';
import { describeError } from '../../state/useMenuEditor';
import { markPageOutdated, unreadableAnswer } from '../../state/outdatedPage';

const newKey = () => crypto.randomUUID();

/** Shown when the hub refuses a save because the section moved on since it was loaded. */
export const SETTINGS_CHANGED_TEXT =
  'Someone else changed these settings after you opened them. Reload to see their changes, then make yours again.';

/**
 * Saving one Settings section: one save at a time, the same key for a resend of the same
 * press (a double press, a retry after a dropped answer) so the hub makes one change, a new
 * key after a save that went through. Only this section is put back into the shared query,
 * so saving one section never resets what is typed in another.
 *
 * Every save sends the revision the form was filled from (`expectedRevision`); the hub
 * refuses it when someone else saved the section since (`changed`), and `reload` fetches
 * theirs and hands it to `onLoaded`, as a save that went through does.
 */
export function useSectionSave<Body, Section extends keyof StoreSettings>(
  section: Section,
  send: (body: Body & { expectedRevision: string }, key: string) => Promise<StoreSettings>,
  onLoaded: (loaded: NonNullable<StoreSettings[Section]>) => void,
) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  const [changed, setChanged] = useState(false);
  const sent = useRef<{ key: string; body: string } | undefined>(undefined);

  const putBack = (value: NonNullable<StoreSettings[Section]>) => {
    client.setQueryData<StoreSettings>(STORE_SETTINGS_QUERY_KEY, (old) => ({
      ...old,
      [section]: value,
    }));
  };

  /** `expectedRevision`: the revision of the section the form was filled from. */
  const save = (body: Body, expectedRevision: string) => {
    const full = { ...body, expectedRevision };
    const text = JSON.stringify(full);
    if (sent.current?.body !== text) sent.current = { key: newKey(), body: text };
    busyRef.current = true;
    setBusy(true);
    send(full, sent.current.key)
      .then((next) => {
        sent.current = undefined;
        const value = next[section];
        if (value !== undefined) {
          putBack(value);
          onLoaded(value);
        }
        setSaved(true);
      })
      .catch((cause: unknown) => {
        if (cause instanceof ApiError && cause.status === 409 && cause.code === SETTINGS_CHANGED) {
          sent.current = undefined;
          setChanged(true);
          return;
        }
        if (unreadableAnswer(cause)) {
          // The hub took the save and said so; only this page, opened before an upgrade,
          // cannot read what it sent back. Saved, and the shell says to reload.
          sent.current = undefined;
          setSaved(true);
          markPageOutdated();
          return;
        }
        setError(describeError(cause));
      })
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
      });
  };

  /** Load the section again (theirs replaces what was typed: the person asked for it). */
  const reload = () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    getStoreSettings()
      .then((fresh) => {
        const value = fresh[section];
        // Only this section goes back into the shared query: what is typed in another
        // section stays as it is.
        if (value !== undefined) {
          putBack(value);
          onLoaded(value);
        }
        setChanged(false);
        setSaved(false);
      })
      .catch((cause: unknown) => {
        setError(describeError(cause));
      })
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
      });
  };

  return {
    busy,
    error,
    saved,
    /** The hub refused the last save: someone else saved this section since it was loaded. */
    changed,
    /** A save is under way: a second press does nothing. */
    isBusy: () => busyRef.current,
    /** Clear the last answer (on any edit, and before a new save). */
    reset: () => {
      setSaved(false);
      setError(undefined);
    },
    clearSaved: () => {
      setSaved(false);
    },
    save,
    reload,
  };
}
