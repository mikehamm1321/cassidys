import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  SETTINGS_CHANGED,
  type ReportTargetsSetting,
  type ReportTargetsSettingsInput,
} from '@cassidys/contracts';
import { ApiError } from '../../api/menu-admin';
import {
  getReportTargets,
  REPORT_TARGETS_QUERY_KEY,
  saveReportTargets,
} from '../../api/report-overview';
import { useShopTime } from '../../api/reports';
import { formatCutoff } from '../../model/shop-time';
import { markPageOutdated, unreadableAnswer } from '../../state/outdatedPage';
import { describeError } from '../../state/useMenuEditor';
import { useUnsavedWork } from '../../state/unsaved';
import { Field } from '../fields';
import { SettingsChanged, sameDraft } from './SettingsChanged';

const LABOR_LABEL = 'Labor target (% of net sales)';
const LATE_LABEL = 'A delivery is late after (minutes, sent to delivered)';
const PARTS = [
  { key: 'lunch', label: 'Lunch starts at' },
  { key: 'afternoon', label: 'Afternoon starts at' },
  { key: 'dinner', label: 'Dinner starts at' },
  { key: 'late', label: 'Late starts at' },
] as const;
type PartKey = (typeof PARTS)[number]['key'];

export interface ReportTargetsDraft {
  labor: string;
  lateMinutes: string;
  lunch: string;
  afternoon: string;
  dinner: string;
  late: string;
}
type Problems = Partial<Record<keyof ReportTargetsDraft | 'dayparts', string>>;

/** Basis points as the percent typed: 2600 "26", 2650 "26.5", 2625 "26.25". */
export function percentFromBps(bps: number): string {
  const fraction = String(bps % 100)
    .padStart(2, '0')
    .replace(/0+$/, '');
  return `${String(Math.floor(bps / 100))}${fraction === '' ? '' : `.${fraction}`}`;
}

/** A typed percent ("26", "26.5", "26.25") as basis points, on the digits; undefined if not one. */
export function bpsFromPercent(text: string): number | undefined {
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) return undefined;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

function draftFrom(settings: ReportTargetsSetting): ReportTargetsDraft {
  const v = settings.value;
  return {
    labor: percentFromBps(v.laborTargetBps),
    lateMinutes: String(v.lateDeliveryMinutes),
    ...v.dayparts,
  };
}

const minutesOf = (time: string) => {
  const [h = 0, m = 0] = time.split(':').map(Number);
  return h * 60 + m;
};

/**
 * The draft as the hub takes it, or what is wrong with it, field by field. The labor target
 * is sent back as loaded when this person may not change it (the owner's, Q-45). The daypart
 * starts must follow one another from the business-day cutoff (the summary's rule).
 */
export function checkReportTargetsDraft(
  draft: ReportTargetsDraft,
  loaded: ReportTargetsSetting,
  cutoff: string,
):
  | { ok: true; value: Omit<ReportTargetsSettingsInput, 'expectedRevision'> }
  | { ok: false; problems: Problems } {
  const problems: Problems = {};
  let laborTargetBps = loaded.value.laborTargetBps;
  if (loaded.canChangeLaborTarget) {
    const bps = bpsFromPercent(draft.labor);
    if (bps === undefined) problems.labor = 'Enter a percent such as 26 or 26.5';
    else if (bps > 10_000) problems.labor = 'From 0 to 100';
    else laborTargetBps = bps;
  }
  const lateText = draft.lateMinutes.trim();
  const lateDeliveryMinutes = Number(lateText);
  if (!/^\d+$/.test(lateText)) problems.lateMinutes = 'Enter a whole number of minutes';
  else if (lateDeliveryMinutes < 10 || lateDeliveryMinutes > 180)
    problems.lateMinutes = 'From 10 to 180';
  for (const { key } of PARTS)
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft[key])) problems[key] = 'Enter a time such as 11:00';
  if (PARTS.every(({ key }) => problems[key] === undefined)) {
    const start = minutesOf(cutoff);
    const fromCutoff = (key: PartKey) => (((minutesOf(draft[key]) - start) % 1440) + 1440) % 1440;
    const order = PARTS.map(({ key }) => fromCutoff(key));
    if (!order.every((m, i) => i === 0 || m > (order[i - 1] ?? 0)))
      problems.dayparts = `Lunch, afternoon, dinner and late must start in that order, counting from the start of the business day (${formatCutoff(cutoff)}).`;
  }
  if (Object.keys(problems).length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: {
      laborTargetBps,
      lateDeliveryMinutes,
      dayparts: {
        lunch: draft.lunch,
        afternoon: draft.afternoon,
        dinner: draft.dinner,
        late: draft.late,
      },
    },
  };
}

/**
 * RPT-O (audit G11): the report targets, on their own route (REPORTS_VIEW): the labor target
 * (the owner's to change; a manager does not see it), the minutes after which a delivery is
 * late, and the starts of the parts of the day. Shows nothing for someone the hub does not
 * let see it, or a hub without the route yet.
 */
export function ReportTargetsSection() {
  const query = useQuery({
    queryKey: REPORT_TARGETS_QUERY_KEY,
    queryFn: getReportTargets,
    retry: false,
  });
  if (query.isPending)
    return (
      <p className="loading" role="status">
        Loading the report targets…
      </p>
    );
  if (query.isError) {
    if (
      query.error instanceof ApiError &&
      (query.error.status === 403 || query.error.status === 404)
    )
      return null;
    return (
      <div className="banner banner-error" role="alert">
        The report targets could not be loaded. {describeError(query.error)}{' '}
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
  }
  return <TargetsForm settings={query.data} />;
}

function TargetsForm({ settings }: { settings: ReportTargetsSetting }) {
  const shop = useShopTime();
  const client = useQueryClient();
  const [loaded, setLoaded] = useState(settings);
  const [draft, setDraft] = useState(() => draftFrom(settings));
  const [problems, setProblems] = useState<Problems>({});
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  const [changed, setChanged] = useState(false);
  const sent = useRef<{ key: string; body: string } | undefined>(undefined);
  useUnsavedWork(sameDraft(draft, draftFrom(loaded)) ? undefined : 'the report targets');

  const take = (next: ReportTargetsSetting) => {
    client.setQueryData(REPORT_TARGETS_QUERY_KEY, next);
    setLoaded(next);
    setDraft(draftFrom(next));
    setProblems({});
  };
  const run = (work: () => Promise<void>) => {
    busyRef.current = true;
    setBusy(true);
    void work().finally(() => {
      busyRef.current = false;
      setBusy(false);
    });
  };

  const save = () => {
    if (busyRef.current) return;
    setSaved(false);
    setError(undefined);
    const checked = checkReportTargetsDraft(draft, loaded, shop.businessDayCutoff);
    if (!checked.ok) {
      setProblems(checked.problems);
      return;
    }
    setProblems({});
    const body = { ...checked.value, expectedRevision: loaded.revision };
    const text = JSON.stringify(body);
    // The same press sent again keeps its key, so the hub makes one change.
    if (sent.current?.body !== text) sent.current = { key: crypto.randomUUID(), body: text };
    const idempotencyKey = sent.current.key;
    run(async () => {
      try {
        take(await saveReportTargets(body, idempotencyKey));
        sent.current = undefined;
        setSaved(true);
        // The reports ask again with the new targets.
        void client.invalidateQueries({
          predicate: (q) => String(q.queryKey[0]).endsWith('-report'),
        });
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409 && cause.code === SETTINGS_CHANGED) {
          sent.current = undefined;
          setChanged(true);
        } else if (unreadableAnswer(cause)) {
          sent.current = undefined;
          setSaved(true);
          markPageOutdated();
        } else setError(describeError(cause));
      }
    });
  };

  const reload = () => {
    if (busyRef.current) return;
    setError(undefined);
    run(async () => {
      try {
        take(await getReportTargets());
        setChanged(false);
        setSaved(false);
      } catch (cause) {
        setError(describeError(cause));
      }
    });
  };

  const edit = (key: keyof ReportTargetsDraft, value: string) => {
    setDraft({ ...draft, [key]: value });
    setSaved(false);
  };

  return (
    <form
      className="section"
      aria-labelledby="settings-report-targets-title"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <h3 id="settings-report-targets-title">Report targets</h3>
      <p className="help">
        The Reports tab compares its figures with these: the Overview&apos;s &quot;Needs a
        look&quot; list and the late deliveries use them, and the business summary splits the day at
        these times.
      </p>
      {loaded.source === 'UNREADABLE' && (
        <div className="banner banner-error" role="alert">
          Part of the saved setting could not be read, so the reports use the defaults for it. What
          the reports use now is shown: press Save to fix it.
        </div>
      )}
      {loaded.source === 'DEFAULT' && (
        <p className="muted">Not saved yet: these are the defaults.</p>
      )}
      <div className="toggles">
        {loaded.canChangeLaborTarget && (
          <Field
            label={LABOR_LABEL}
            error={problems.labor}
            hint="The owner's target: 26 by default."
          >
            <input
              className="input input-number"
              type="text"
              inputMode="decimal"
              aria-label={LABOR_LABEL}
              value={draft.labor}
              onChange={(e) => {
                edit('labor', e.target.value);
              }}
            />
          </Field>
        )}
        <Field
          label={LATE_LABEL}
          error={problems.lateMinutes}
          hint="From sent to the kitchen to delivered: 45 by default."
        >
          <input
            className="input input-number"
            type="text"
            inputMode="numeric"
            aria-label={LATE_LABEL}
            value={draft.lateMinutes}
            onChange={(e) => {
              edit('lateMinutes', e.target.value);
            }}
          />
        </Field>
      </div>
      <fieldset className="toggles">
        <legend>Parts of the day</legend>
        <p className="help">
          Before lunch runs from the start of the business day (
          {formatCutoff(shop.businessDayCutoff)}
          ); late runs to the end of it. Defaults: 11:00, 14:00, 17:00 and 21:00.
        </p>
        {PARTS.map(({ key, label }) => (
          <Field key={key} label={label} error={problems[key]}>
            <input
              className="input"
              type="time"
              aria-label={label}
              value={draft[key]}
              onChange={(e) => {
                edit(key, e.target.value);
              }}
            />
          </Field>
        ))}
        {problems.dayparts !== undefined && (
          <p className="field-problem" role="alert">
            {problems.dayparts}
          </p>
        )}
      </fieldset>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          Not saved. {error}
        </div>
      )}
      {changed && <SettingsChanged busy={busy} onReload={reload} />}
      {saved && (
        <div className="banner banner-ok" role="status">
          Saved. The reports use it from now on.
        </div>
      )}
      <button type="submit" className="btn btn-primary" disabled={busy || changed}>
        {busy ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}
