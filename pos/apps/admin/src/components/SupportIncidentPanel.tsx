import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SupportIncident, SupportIncidentDetail, SupportSeverity } from '@cassidys/contracts';
import {
  actOnSupportIncident,
  describeRefusal,
  getSupportIncident,
  isNotUnderstood,
  isUnreachable,
  NOT_UNDERSTOOD,
  type SupportAction,
} from '../api/support';
import { describeError } from '../state/useMenuEditor';
import {
  developerText,
  devicesText,
  exactTime,
  frozenText,
  historyNewestFirst,
  historyText,
  noteProblem,
  relativeTime,
  SUPPORT_NOTE_MAX,
} from '../model/support';

/** A drawn mark beside the severity word (never the colour alone). Decorative. */
export function SeverityIcon({ severity }: { severity: SupportSeverity }) {
  return (
    <svg
      className="support-sev-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      aria-hidden="true"
    >
      {severity === 'critical' ? (
        <>
          <path d="M8.2 3h7.6L21 8.2v7.6L15.8 21H8.2L3 15.8V8.2z" />
          <path d="M12 7.5v5.5M12 16.5v.01" />
        </>
      ) : (
        <>
          <path d="M12 3.5 22 20H2z" />
          <path d="M12 9.5v4.5M12 17v.01" />
        </>
      )}
    </svg>
  );
}

/**
 * One problem, opened from its row: what the hub saw, when, where, what happened to it
 * (newest first), the two actions, and the stacks folded away under "For the developer".
 */
export function SupportIncidentPanel({
  id,
  incident,
  now,
  timeZone,
  refreshMs,
  onDone,
}: {
  id: string;
  incident: SupportIncident;
  now: Date;
  timeZone: string;
  refreshMs: number;
  onDone: (message: string) => Promise<void>;
}) {
  const detail = useQuery({
    queryKey: ['support-incident', incident.id],
    queryFn: () => getSupportIncident(incident.id),
    refetchInterval: refreshMs,
    retry: false,
  });
  const d = detail.data;
  // The list's row is always there; the detail adds the stacks and the history.
  const shown: SupportIncident = d ?? incident;
  const frozen = d === undefined ? undefined : frozenText(d.frozenMs);
  const when = (iso: string) =>
    `${exactTime(iso, now, timeZone)} (${relativeTime(iso, now, timeZone)})`;

  return (
    <div id={id} className="support-detail" role="region" aria-label={`Details: ${incident.title}`}>
      {shown.detail !== '' && <p className="support-detail-text">{shown.detail}</p>}
      {frozen !== undefined && <p className="support-detail-text">{frozen}</p>}
      <dl className="support-facts">
        <div>
          <dt>First seen</dt>
          <dd>{when(shown.firstAt)}</dd>
        </div>
        <div>
          <dt>Last seen</dt>
          <dd>{when(shown.lastAt)}</dd>
        </div>
        <div>
          <dt>How many times</dt>
          <dd>{shown.count === 1 ? 'Once' : `${String(shown.count)} times`}</dd>
        </div>
        <div>
          <dt>Where</dt>
          <dd>
            {shown.devices.length > 1
              ? shown.devices.map((dev) => dev.name).join(', ') +
                (shown.deviceCount > shown.devices.length
                  ? ` and ${String(shown.deviceCount - shown.devices.length)} more`
                  : '')
              : capitalise(devicesText(shown))}
          </dd>
        </div>
      </dl>

      <Actions incident={incident} onDone={onDone} />

      {detail.isPending && <p className="loading">Loading what happened…</p>}
      {detail.error !== null && (
        <div className="banner banner-error" role="status">
          {isUnreachable(detail.error)
            ? "Can't reach the hub right now, so the history is not shown."
            : isNotUnderstood(detail.error)
              ? NOT_UNDERSTOOD
              : `Could not load what happened: ${describeError(detail.error)}`}
          {d !== undefined && ' Showing what was loaded before.'}
        </div>
      )}
      {d !== undefined && (
        <>
          <h4>What happened</h4>
          {d.history.length === 0 ? (
            <p className="muted">Nothing recorded yet.</p>
          ) : (
            <ol className="support-history" aria-label="What happened">
              {historyNewestFirst(d.history).map((h, i) => (
                <li key={`${h.at}-${String(i)}`}>
                  <span>{historyText(h)}</span>
                  <span className="support-history-when">
                    <time dateTime={h.at}>{exactTime(h.at, now, timeZone)}</time>
                    {' · '}
                    {relativeTime(h.at, now, timeZone)}
                  </span>
                </li>
              ))}
            </ol>
          )}
          <DeveloperSection detail={d} />
        </>
      )}
    </div>
  );
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const ACTION_LABEL: Record<SupportAction, string> = {
  acknowledge: 'Mark as seen',
  resolve: 'Mark as fixed',
};
const ACTION_DONE: Record<SupportAction, string> = {
  acknowledge: 'Marked as seen',
  resolve: 'Marked as fixed',
};
const MONITOR_LINE = 'This clears by itself when the check passes; mark it fixed only to hide it.';

function Actions({
  incident,
  onDone,
}: {
  incident: SupportIncident;
  onDone: (message: string) => Promise<void>;
}) {
  const [action, setAction] = useState<SupportAction | undefined>(undefined);
  // After Cancel, the focus goes back to the button that opened the form.
  const [returnTo, setReturnTo] = useState<SupportAction | undefined>(undefined);
  const buttons = useRef<Partial<Record<SupportAction, HTMLButtonElement | null>>>({});
  useEffect(() => {
    if (action !== undefined || returnTo === undefined) return;
    buttons.current[returnTo]?.focus();
    setReturnTo(undefined);
  }, [action, returnTo]);
  if (incident.status === 'RESOLVED') return null;
  const offered: SupportAction[] =
    incident.status === 'OPEN' ? ['acknowledge', 'resolve'] : ['resolve'];
  if (action !== undefined)
    return (
      <ActionForm
        incident={incident}
        action={action}
        onCancel={() => {
          setReturnTo(action);
          setAction(undefined);
        }}
        onDone={async (message) => {
          await onDone(message);
          setAction(undefined);
        }}
      />
    );
  return (
    <div className="support-actions" role="group" aria-label="What to do with it">
      {offered.map((a) => (
        <div key={a} className="support-action">
          <button
            ref={(el) => {
              buttons.current[a] = el;
            }}
            type="button"
            className={`btn${a === 'resolve' ? '' : ' btn-primary'}`}
            onClick={() => {
              setAction(a);
            }}
          >
            {ACTION_LABEL[a]}
          </button>
          {a === 'resolve' && incident.source === 'MONITOR' && (
            <p className="field-hint support-action-hint">{MONITOR_LINE}</p>
          )}
        </div>
      ))}
    </div>
  );
}

function ActionForm({
  incident,
  action,
  onCancel,
  onDone,
}: {
  incident: SupportIncident;
  action: SupportAction;
  onCancel: () => void;
  onDone: (message: string) => Promise<void>;
}) {
  const noteId = useId();
  const noteRef = useRef<HTMLTextAreaElement>(null);
  // The form replaces the button that opened it: the note takes the focus.
  useEffect(() => {
    noteRef.current?.focus();
  }, []);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const tooLong = noteProblem(note);
  const send = () => {
    if (tooLong !== undefined) {
      setError(tooLong);
      return;
    }
    setBusy(true);
    setError(undefined);
    actOnSupportIncident(incident.id, action, note)
      .then(async () => {
        await onDone(`${ACTION_DONE[action]}: ${incident.title}`);
      })
      .catch((cause: unknown) => {
        setError(describeRefusal(cause));
        setBusy(false);
      });
  };
  return (
    <form
      className="support-form"
      aria-label={ACTION_LABEL[action]}
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      {action === 'resolve' && incident.source === 'MONITOR' && (
        <p className="banner banner-info">{MONITOR_LINE}</p>
      )}
      <div className={`field${tooLong === undefined ? '' : ' field-error'}`}>
        <label className="field-label" htmlFor={noteId}>
          Note (optional): what was done
        </label>
        <textarea
          id={noteId}
          ref={noteRef}
          className="input"
          rows={2}
          maxLength={SUPPORT_NOTE_MAX}
          value={note}
          disabled={busy}
          aria-describedby={`${noteId}-count`}
          onChange={(e) => {
            setNote(e.target.value);
          }}
        />
        <span className="field-hint" id={`${noteId}-count`}>
          {note.trim().length} of {SUPPORT_NOTE_MAX} characters
        </span>
      </div>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <div className="support-form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Sending…' : ACTION_LABEL[action]}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function DeveloperSection({ detail }: { detail: SupportIncidentDetail }) {
  const [copied, setCopied] = useState<'done' | 'unavailable' | undefined>(undefined);
  const copy = () => {
    const clipboard = (navigator as { clipboard?: Clipboard }).clipboard;
    if (clipboard === undefined) {
      setCopied('unavailable');
      return;
    }
    clipboard.writeText(developerText(detail)).then(
      () => {
        setCopied('done');
      },
      () => {
        setCopied('unavailable');
      },
    );
  };
  const hasStack = detail.stack !== null || detail.componentStack !== null;
  return (
    <details className="support-dev">
      <summary>For the developer</summary>
      <dl className="support-dev-facts">
        <div>
          <dt>{detail.source === 'MONITOR' ? 'Check' : 'Kind'}</dt>
          <dd className="mono">{detail.kind}</dd>
        </div>
        {detail.screen !== null && (
          <div>
            <dt>Screen</dt>
            <dd className="mono">{detail.screen}</dd>
          </div>
        )}
        <div>
          <dt>Incident</dt>
          <dd className="mono">{detail.id}</dd>
        </div>
      </dl>
      {hasStack ? (
        <pre className="support-stack" tabIndex={0} aria-label="Stack">
          {[
            detail.stack ?? undefined,
            detail.componentStack === null
              ? undefined
              : `Component stack:\n${detail.componentStack}`,
          ]
            .filter((s) => s !== undefined)
            .join('\n\n')}
        </pre>
      ) : (
        <p className="muted">No stack was sent with this problem.</p>
      )}
      <div className="support-copy">
        <button type="button" className="btn btn-small" onClick={copy}>
          Copy
        </button>
        <span role="status" className="muted">
          {copied === 'done'
            ? 'Copied.'
            : copied === 'unavailable'
              ? 'This browser would not copy it. Select the text above and copy it by hand.'
              : ''}
        </span>
      </div>
    </details>
  );
}
