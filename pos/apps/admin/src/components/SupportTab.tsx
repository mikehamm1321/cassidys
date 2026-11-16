import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { SupportIncident } from '@cassidys/contracts';
import {
  getSupportIncidents,
  isNotUnderstood,
  isUnreachable,
  NOT_UNDERSTOOD,
} from '../api/support';
import type { SupportView } from '../api/support';
import { useShopTime } from '../api/reports';
import { describeError } from '../state/useMenuEditor';
import {
  exactTime,
  relativeTime,
  rowHint,
  SEVERITY_WORD,
  sortIncidents,
  statusText,
  summaryLine,
  versionText,
} from '../model/support';
import { SupportIncidentPanel, SeverityIcon } from './SupportIncidentPanel';

/** How often the list is loaded again while the tab is shown and the browser tab is visible. */
export const SUPPORT_REFRESH_MS = 60_000;

const VIEWS: { id: SupportView; label: string }[] = [
  { id: 'open', label: 'Open' },
  { id: 'all', label: 'All' },
];

/**
 * Support, step S0 (SUPPORT_AGENTS.md §4.2 "Back office: a new Support tab"): the problems
 * the hub has recorded (a screen crashed or froze, a monitor check is failing), in plain
 * words, and a way to mark one as seen or fixed. Staff who manage devices (DEVICE_REGISTER).
 *
 * The list is loaded when the tab opens, on Refresh, and every minute while it is shown and
 * the browser tab is visible (react-query stops the interval in a hidden tab and on unmount).
 * If the hub stops answering, the last list stays on screen, greyed, with when it was loaded.
 */
export function SupportTab({
  now = () => new Date(),
  refreshMs = SUPPORT_REFRESH_MS,
}: {
  now?: () => Date;
  refreshMs?: number;
}) {
  const client = useQueryClient();
  const shop = useShopTime();
  const [view, setView] = useState<SupportView>('open');
  const [openId, setOpenId] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const list = useQuery({
    queryKey: ['support-incidents', view],
    queryFn: () => getSupportIncidents(view),
    refetchInterval: refreshMs,
    retry: false,
  });
  const at = now();
  const tz = shop.timeZone;
  const data = list.data;
  const stale = list.error !== null && data !== undefined;
  const loadedAt = list.dataUpdatedAt === 0 ? undefined : exactTime(list.dataUpdatedAt, at, tz);

  const refresh = () => {
    setNotice(undefined);
    void list.refetch();
    void client.invalidateQueries({ queryKey: ['support-incident'] });
  };

  const afterAction = async (message: string) => {
    setNotice(message);
    await Promise.all([
      client.invalidateQueries({ queryKey: ['support-incidents'] }),
      client.invalidateQueries({ queryKey: ['support-incident'] }),
    ]);
  };

  const incidents = data === undefined ? [] : sortIncidents(data.incidents);

  return (
    <section className="reports support" aria-labelledby="support-title">
      <div className="reports-head">
        <h2 id="support-title" className="support-title">
          Support
          {data !== undefined && data.openCount > 0 && (
            <span className="badge badge-error support-badge">{data.openCount} new</span>
          )}
        </h2>
        <p className="muted">
          Problems the hub has recorded: a screen that crashed or froze, or a check on the hub that
          is failing. Mark one as seen when someone is on it, and as fixed when it is sorted.
        </p>
      </div>

      <div className="reports-range support-bar" role="group" aria-label="Which problems">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            className={`btn${view === v.id ? ' btn-selected' : ''}`}
            aria-pressed={view === v.id}
            onClick={() => {
              setView(v.id);
              setNotice(undefined);
            }}
          >
            {v.label}
          </button>
        ))}
        <span className="support-checked muted" aria-live="polite">
          {list.isFetching
            ? 'Checking…'
            : loadedAt !== undefined && !stale
              ? `Checked at ${loadedAt}`
              : ''}
        </span>
        <button
          type="button"
          className="btn btn-small support-refresh"
          disabled={list.isFetching}
          onClick={refresh}
        >
          Refresh
        </button>
      </div>

      {notice !== undefined && (
        <div className="banner banner-ok" role="status">
          {notice}
        </div>
      )}

      {list.isPending && <p className="loading">Loading the problems the hub has recorded…</p>}

      {list.error !== null && data === undefined && (
        <div className="banner banner-error" role="alert">
          <span>
            {isUnreachable(list.error)
              ? "Can't reach the hub right now."
              : isNotUnderstood(list.error)
                ? NOT_UNDERSTOOD
                : `Could not load the problems: ${describeError(list.error)}`}
          </span>
          <button type="button" className="btn btn-small" onClick={refresh}>
            Try again
          </button>
        </div>
      )}

      {stale && (
        <div className="banner banner-error" role="status">
          <span>
            {isUnreachable(list.error)
              ? "Can't reach the hub right now."
              : isNotUnderstood(list.error)
                ? NOT_UNDERSTOOD
                : `Could not load the problems again: ${describeError(list.error)}`}{' '}
            Showing what was loaded at {loadedAt}.
          </span>
          <button type="button" className="btn btn-small" onClick={refresh}>
            Try again
          </button>
        </div>
      )}

      {data !== undefined && data.truncated && (
        <p className="banner banner-info" role="status">
          Only the {data.incidents.length} most recent problems are shown.
        </p>
      )}

      {data !== undefined && incidents.length === 0 && (
        <p className="reports-empty" role="status">
          {view === 'open'
            ? 'Nothing needs attention. The screens and the hub have reported no problems.'
            : 'The hub has not recorded any problems.'}
        </p>
      )}

      {incidents.length > 0 && (
        <ul
          className={`support-list${stale ? ' support-stale' : ''}`}
          aria-label={view === 'open' ? 'Open problems' : 'All problems'}
        >
          {incidents.map((incident) => (
            <IncidentRow
              key={incident.id}
              incident={incident}
              now={at}
              timeZone={tz}
              open={openId === incident.id}
              onToggle={() => {
                setOpenId(openId === incident.id ? undefined : incident.id);
              }}
              refreshMs={refreshMs}
              onDone={afterAction}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function IncidentRow({
  incident,
  now,
  timeZone,
  open,
  onToggle,
  refreshMs,
  onDone,
}: {
  incident: SupportIncident;
  now: Date;
  timeZone: string;
  open: boolean;
  onToggle: () => void;
  refreshMs: number;
  onDone: (message: string) => Promise<void>;
}) {
  const panelId = `support-detail-${incident.id}`;
  const version = versionText(incident);
  const status = statusText(incident);
  const hint = rowHint(incident);
  const active = incident.status !== 'RESOLVED';
  return (
    <li
      className={`support-row support-${incident.severity}${active ? '' : ' support-row-done'}${open ? ' support-row-open' : ''}`}
    >
      <button
        type="button"
        className="support-row-main"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={onToggle}
      >
        <span className="support-sev">
          <SeverityIcon severity={incident.severity} />
          {SEVERITY_WORD[incident.severity]}
        </span>
        <span className="support-row-body">
          <span className="support-row-title">{incident.title}</span>
          {hint !== undefined && <span className="support-row-hint">{hint}</span>}
          <span className="support-row-meta">
            {summaryLine(incident, now, timeZone)}
            {' · '}
            <span className="support-when">
              last {relativeTime(incident.lastAt, now, timeZone)} (
              <time dateTime={incident.lastAt}>{exactTime(incident.lastAt, now, timeZone)}</time>)
            </span>
            {version !== undefined && (
              <>
                {' · '}
                {version}
              </>
            )}
          </span>
        </span>
        <span className={`support-status support-status-${incident.status.toLowerCase()}`}>
          {status}
        </span>
        <span className="support-chevron" aria-hidden="true" />
      </button>
      {open && (
        <SupportIncidentPanel
          id={panelId}
          incident={incident}
          now={now}
          timeZone={timeZone}
          refreshMs={refreshMs}
          onDone={onDone}
        />
      )}
    </li>
  );
}
