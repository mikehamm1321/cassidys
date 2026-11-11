import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { StoreSettings } from '@cassidys/contracts';
import { STORE_SETTINGS_QUERY_KEY } from '../../api/store-settings';
import { describeError } from '../../state/useMenuEditor';

const newKey = () => crypto.randomUUID();

/**
 * Saving one Settings section: one save at a time, the same key for a resend of the same
 * press (a double press, a retry after a dropped answer) so the hub makes one change, a new
 * key after a save that went through. Only this section is put back into the shared query,
 * so saving one section never resets what is typed in another.
 */
export function useSectionSave<Body, Section extends keyof StoreSettings>(
  section: Section,
  send: (body: Body, key: string) => Promise<StoreSettings>,
  onSaved: (saved: NonNullable<StoreSettings[Section]>) => void,
) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  const sent = useRef<{ key: string; body: string } | undefined>(undefined);

  const save = (body: Body) => {
    const text = JSON.stringify(body);
    if (sent.current?.body !== text) sent.current = { key: newKey(), body: text };
    busyRef.current = true;
    setBusy(true);
    send(body, sent.current.key)
      .then((next) => {
        sent.current = undefined;
        const value = next[section];
        if (value !== undefined) {
          client.setQueryData<StoreSettings>(STORE_SETTINGS_QUERY_KEY, (old) => ({
            ...old,
            [section]: value,
          }));
          onSaved(value);
        }
        setSaved(true);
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
  };
}
