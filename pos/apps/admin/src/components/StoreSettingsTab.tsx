import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { RouteSuggestionSettingsInput, StoreSettings } from '@cassidys/contracts';
import {
  getStoreSettings,
  kmToMeters,
  metersToKm,
  parseDecimal,
  positionText,
  roundPosition,
  saveRouteSuggestions,
} from '../api/store-settings';
import { describeError } from '../state/useMenuEditor';
import { Field, Toggle } from './fields';

const QUERY_KEY = ['store-settings'] as const;
const newKey = () => crypto.randomUUID();

/**
 * Shop settings managers change (kept in `locations.settings`). One section per feature;
 * each section saves only its own part, so later sections (staffing, loyalty) are added as
 * further components below without touching this one.
 */
export function StoreSettingsTab() {
  const query = useQuery({ queryKey: QUERY_KEY, queryFn: getStoreSettings });
  if (query.isPending)
    return (
      <p className="loading" role="status">
        Loading settings…
      </p>
    );
  if (query.isError)
    return (
      <div className="banner banner-error" role="alert">
        Settings could not be loaded. {describeError(query.error)}{' '}
        <button
          type="button"
          className="btn"
          onClick={() => {
            void query.refetch();
          }}
        >
          Try again
        </button>
      </div>
    );
  return (
    <div className="settings">
      <h2>Settings</h2>
      <RouteSuggestionsSection settings={query.data.routeSuggestions} />
    </div>
  );
}

interface Draft {
  enabled: boolean;
  latitude: string;
  longitude: string;
  maxStops: string;
  spreadKm: string;
  maxWaitMinutes: string;
}
type Problems = Partial<Record<keyof Draft, string>>;

function draftFrom(settings: StoreSettings['routeSuggestions']): Draft {
  const v = settings.value;
  return {
    enabled: v.enabled,
    latitude: v.shop === undefined ? '' : positionText(v.shop.latitude),
    longitude: v.shop === undefined ? '' : positionText(v.shop.longitude),
    maxStops: String(v.maxStops),
    spreadKm: metersToKm(v.maxSpreadMeters),
    maxWaitMinutes: String(v.maxWaitMinutes),
  };
}

/** The draft as the hub takes it, or what is wrong with it, field by field. */
function checkRouteDraft(
  draft: Draft,
): { ok: true; value: RouteSuggestionSettingsInput } | { ok: false; problems: Problems } {
  const problems: Problems = {};
  const lat = draft.latitude.trim();
  const lng = draft.longitude.trim();
  let shop: { latitude: number; longitude: number } | undefined;
  if (lat !== '' || lng !== '') {
    const latitude = parseDecimal(lat);
    const longitude = parseDecimal(lng);
    if (lat === '') problems.latitude = 'Enter the latitude too, or leave both blank';
    else if (latitude === undefined) problems.latitude = 'Enter a decimal, like 36.97411';
    else if (latitude < -90 || latitude > 90) problems.latitude = 'Latitude is from -90 to 90';
    if (lng === '') problems.longitude = 'Enter the longitude too, or leave both blank';
    else if (longitude === undefined) problems.longitude = 'Enter a decimal, like -122.03079';
    else if (longitude < -180 || longitude > 180)
      problems.longitude = 'Longitude is from -180 to 180';
    if (latitude !== undefined && longitude !== undefined)
      shop = { latitude: roundPosition(latitude), longitude: roundPosition(longitude) };
  }
  const maxStops = Number(draft.maxStops);
  if (![1, 2, 3].includes(maxStops)) problems.maxStops = 'Choose 1, 2 or 3 stops';
  const meters = kmToMeters(draft.spreadKm);
  if (meters === undefined) problems.spreadKm = 'Enter kilometres, like 2 or 0.5';
  else if (meters < 100 || meters > 20_000) problems.spreadKm = 'From 0.1 to 20 km';
  const wait = draft.maxWaitMinutes.trim();
  if (!/^\d+$/.test(wait)) problems.maxWaitMinutes = 'Enter whole minutes, like 6';
  else if (Number(wait) > 30) problems.maxWaitMinutes = 'At most 30 minutes';
  if (Object.keys(problems).length > 0 || meters === undefined) return { ok: false, problems };
  return {
    ok: true,
    value: {
      enabled: draft.enabled,
      maxStops,
      maxSpreadMeters: meters,
      maxWaitMinutes: Number(wait),
      ...(shop === undefined ? {} : { shop }),
    },
  };
}

function RouteSuggestionsSection({ settings }: { settings: StoreSettings['routeSuggestions'] }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState(() => draftFrom(settings));
  const [problems, setProblems] = useState<Problems>({});
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  // The same Save sent again (a double press, a retry after a dropped answer) reuses its key,
  // so the hub makes one change. A new key after a save that went through.
  const sent = useRef<{ key: string; body: string } | undefined>(undefined);
  const set = (patch: Partial<Draft>) => {
    setDraft({ ...draft, ...patch });
    setSaved(false);
  };

  const save = () => {
    if (busyRef.current) return;
    setSaved(false);
    setError(undefined);
    const checked = checkRouteDraft(draft);
    if (!checked.ok) {
      setProblems(checked.problems);
      return;
    }
    setProblems({});
    const text = JSON.stringify(checked.value);
    if (sent.current?.body !== text) sent.current = { key: newKey(), body: text };
    busyRef.current = true;
    setBusy(true);
    saveRouteSuggestions(checked.value, sent.current.key)
      .then((next) => {
        sent.current = undefined;
        client.setQueryData(QUERY_KEY, next);
        setDraft(draftFrom(next.routeSuggestions));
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

  const text = (key: 'latitude' | 'longitude' | 'spreadKm' | 'maxWaitMinutes', label: string) => (
    <Field label={label} error={problems[key]}>
      <input
        className="input input-number"
        type="text"
        inputMode="decimal"
        // Named by the label alone, so a problem shown under it does not rename the field.
        aria-label={label}
        value={draft[key]}
        onChange={(e) => {
          set({ [key]: e.target.value });
        }}
      />
    </Field>
  );

  return (
    <form
      className="section"
      aria-labelledby="settings-route-title"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <h3 id="settings-route-title">Delivery route suggestions</h3>
      <p className="help">
        When on, the dispatch board shows a strip above the ready orders suggesting which deliveries
        to send together and in what drop order; it never sends a driver by itself.
      </p>
      {settings.source === 'UNREADABLE' && (
        <div className="banner banner-error" role="alert">
          The saved setting could not be read, so the dispatch board shows no suggestions. The
          defaults are shown: press Save to fix it.
        </div>
      )}
      {settings.source === 'DEFAULT' && (
        <p className="muted">Not saved yet: these are the defaults.</p>
      )}
      <div className="toggles">
        <Toggle
          label="Suggest runs on the dispatch board"
          offLabel="Suggestions off"
          checked={draft.enabled}
          onChange={(enabled) => {
            set({ enabled });
          }}
        />
      </div>
      <fieldset className="section-panel">
        <legend className="field-label">
          Shop position (blank: the centre of the delivery circle on the menu)
        </legend>
        <div className="toggles">
          {text('latitude', 'Latitude')}
          {text('longitude', 'Longitude')}
        </div>
      </fieldset>
      <div className="toggles">
        <Field label="Most stops in one run" error={problems.maxStops}>
          <select
            className="input input-number"
            aria-label="Most stops in one run"
            value={draft.maxStops}
            onChange={(e) => {
              set({ maxStops: e.target.value });
            }}
          >
            <option value="1">1</option>
            <option value="2">2</option>
            <option value="3">3</option>
          </select>
        </Field>
        {text('spreadKm', 'Farthest apart (km)')}
        {text('maxWaitMinutes', 'Longest wait for a partner (minutes)')}
      </div>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          Not saved. {error}
        </div>
      )}
      {saved && (
        <div className="banner banner-ok" role="status">
          Saved. The dispatch board uses it from its next refresh.
        </div>
      )}
      <button type="submit" className="btn btn-primary" disabled={busy}>
        {busy ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}
