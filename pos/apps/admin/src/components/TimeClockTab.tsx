import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Timesheet, TimeShift } from '@cassidys/contracts';
import { addDays, businessDate, saveCsv } from '../api/reports';
import {
  addShift,
  fixShift,
  fromLocalInput,
  getPayrollCsv,
  getTimesheet,
  toLocalInput,
  weekStart,
} from '../api/time-clock';
import { describeError } from '../state/useMenuEditor';

type Person = Timesheet['employees'][number];
interface BreakDraft {
  kind: 'MEAL' | 'REST';
  startAt: string;
  endAt: string;
}
interface Draft {
  clockInAt: string;
  clockOutAt: string;
  breaks: BreakDraft[];
  reason: string;
}

const hours = (minutes: number) =>
  `${String(Math.floor(minutes / 60))}:${String(minutes % 60).padStart(2, '0')}`;
const clock = (iso: string) =>
  new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const timeOnly = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

/**
 * M9-T08e: the manager's time clock (TIME_MANAGE). One workweek at a time (Sunday to
 * Saturday, so weekly overtime is complete): each person's hours and flags, their shifts,
 * fixing a shift or adding a forgotten one with a reason, and the payroll download.
 */
export function TimeClockTab({ now = () => new Date() }: { now?: () => Date }) {
  const thisWeek = weekStart(businessDate(now()));
  const [from, setFrom] = useState(thisWeek);
  const to = addDays(from, 6);
  const sheet = useQuery({
    queryKey: ['timesheet', from],
    queryFn: () => getTimesheet(from, to),
    retry: false,
  });
  const [downloadError, setDownloadError] = useState<string | undefined>(undefined);

  return (
    <section className="reports" aria-labelledby="timeclock-title">
      <div className="reports-head">
        <h2 id="timeclock-title">Time clock</h2>
        <p className="muted">
          A workweek runs Sunday to Saturday (each day to 4 AM). Flags are for you and payroll to
          check; they are not a pay calculation.
        </p>
      </div>
      <div className="reports-range" role="group" aria-label="Week">
        <button
          type="button"
          className="btn"
          onClick={() => {
            setFrom(addDays(from, -7));
          }}
        >
          ← Previous week
        </button>
        <button
          type="button"
          className={`btn${from === thisWeek ? ' btn-selected' : ''}`}
          aria-pressed={from === thisWeek}
          onClick={() => {
            setFrom(thisWeek);
          }}
        >
          This week
        </button>
        <button
          type="button"
          className="btn"
          disabled={from >= thisWeek}
          onClick={() => {
            setFrom(addDays(from, 7));
          }}
        >
          Next week →
        </button>
        <span className="timeclock-week" aria-live="polite">
          {from} to {to}
        </span>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            setDownloadError(undefined);
            getPayrollCsv(from, to)
              .then((text) => {
                saveCsv(text, `payroll-${from}-to-${to}.csv`);
              })
              .catch((cause: unknown) => {
                setDownloadError(describeError(cause));
              });
          }}
        >
          Download payroll CSV
        </button>
      </div>
      {downloadError !== undefined && (
        <div className="banner banner-error" role="alert">
          Could not download: {downloadError}
        </div>
      )}
      {sheet.isPending && <p className="loading">Loading the timesheet…</p>}
      {sheet.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load the timesheet: {describeError(sheet.error)}
        </div>
      )}
      {sheet.data !== undefined && (
        <div className="timeclock-people">
          {sheet.data.employees.map((p) => (
            <PersonCard key={p.employee.id} person={p} weekFrom={from} />
          ))}
        </div>
      )}
    </section>
  );
}

function PersonCard({ person, weekFrom }: { person: Person; weekFrom: string }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<TimeShift | 'new' | undefined>(undefined);
  const t = person.totals;
  const name = person.employee.displayName;
  return (
    <section className="reports-section" aria-label={name}>
      <div className="reports-section-head">
        <h3>
          {name}
          {!person.employee.active && <span className="muted"> (inactive)</span>}
        </h3>
        <button
          type="button"
          className="btn btn-small"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
        >
          {open ? 'Hide shifts' : `Shifts (${String(person.shifts.length)})`}
        </button>
      </div>
      <dl className="timeclock-totals">
        <div>
          <dt>Worked</dt>
          <dd>{hours(t.workedMinutes)}</dd>
        </div>
        <div>
          <dt>Regular</dt>
          <dd>{hours(t.regularMinutes)}</dd>
        </div>
        <div>
          <dt>Overtime</dt>
          <dd>{hours(t.overtimeMinutes)}</dd>
        </div>
        <div>
          <dt>Double time</dt>
          <dd>{hours(t.doubleTimeMinutes)}</dd>
        </div>
      </dl>
      {person.flags.length > 0 && (
        <ul className="timeclock-flags" aria-label={`Flags for ${name}`}>
          {person.flags.map((f, i) => (
            <li key={`${f.code}-${String(i)}`}>
              {f.workday !== undefined && <strong>{f.workday}: </strong>}
              {f.message}
            </li>
          ))}
        </ul>
      )}
      {open && (
        <>
          <ul className="timeclock-shifts">
            {person.shifts.map((s) => (
              <li key={s.id}>
                <span>
                  {clock(s.clockInAt)} –{' '}
                  {s.clockOutAt === null ? 'still clocked in' : timeOnly(s.clockOutAt)}
                  {s.breaks.map((b, i) => (
                    <span key={i} className="muted">
                      {' '}
                      · {b.kind === 'MEAL' ? 'meal' : 'rest'} {timeOnly(b.startAt)}–
                      {b.endAt === null ? '…' : timeOnly(b.endAt)}
                    </span>
                  ))}
                  {s.edited && <span className="muted"> · fixed</span>}
                </span>
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => {
                    setEditing(s);
                  }}
                >
                  Fix
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              setEditing('new');
            }}
          >
            Add a shift
          </button>
        </>
      )}
      {editing !== undefined && (
        <ShiftEditor
          person={person}
          shift={editing === 'new' ? undefined : editing}
          weekFrom={weekFrom}
          onClose={() => {
            setEditing(undefined);
          }}
        />
      )}
    </section>
  );
}

function ShiftEditor({
  person,
  shift,
  weekFrom,
  onClose,
}: {
  person: Person;
  shift: TimeShift | undefined;
  weekFrom: string;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => ({
    clockInAt: shift === undefined ? '' : toLocalInput(shift.clockInAt),
    clockOutAt: shift?.clockOutAt == null ? '' : toLocalInput(shift.clockOutAt),
    breaks:
      shift?.breaks.map((b) => ({
        kind: b.kind,
        startAt: toLocalInput(b.startAt),
        endAt: b.endAt === null ? '' : toLocalInput(b.endAt),
      })) ?? [],
    reason: '',
  }));
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<Draft>) => {
    setDraft({ ...draft, ...patch });
  };
  const setBreak = (i: number, patch: Partial<BreakDraft>) => {
    set({ breaks: draft.breaks.map((b, j) => (j === i ? { ...b, ...patch } : b)) });
  };
  const title =
    shift === undefined
      ? `Add a shift for ${person.employee.displayName}`
      : `Fix ${person.employee.displayName}'s shift`;

  const save = () => {
    if (draft.clockInAt === '' || draft.reason.trim() === '') {
      setError('Enter the clock-in time and a reason');
      return;
    }
    const times = {
      clockInAt: fromLocalInput(draft.clockInAt),
      clockOutAt: draft.clockOutAt === '' ? null : fromLocalInput(draft.clockOutAt),
      breaks: draft.breaks
        .filter((b) => b.startAt !== '')
        .map((b) => ({
          kind: b.kind,
          startAt: fromLocalInput(b.startAt),
          endAt: b.endAt === '' ? null : fromLocalInput(b.endAt),
        })),
      reason: draft.reason.trim(),
    };
    setBusy(true);
    setError(undefined);
    const done =
      shift === undefined
        ? addShift({ ...times, employeeId: person.employee.id })
        : fixShift(shift.id, { ...times, expectedRevision: shift.revision });
    done
      .then(async () => {
        await client.invalidateQueries({ queryKey: ['timesheet', weekFrom] });
        onClose();
      })
      .catch((cause: unknown) => {
        setError(describeError(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <form
      className="timeclock-editor"
      aria-label={title}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <h4>{title}</h4>
      <div className="timeclock-editor-row">
        <label className="reports-date">
          Clock in
          <input
            type="datetime-local"
            value={draft.clockInAt}
            onChange={(e) => {
              set({ clockInAt: e.target.value });
            }}
          />
        </label>
        <label className="reports-date">
          Clock out (empty: still working)
          <input
            type="datetime-local"
            value={draft.clockOutAt}
            onChange={(e) => {
              set({ clockOutAt: e.target.value });
            }}
          />
        </label>
      </div>
      {draft.breaks.map((b, i) => (
        <div
          key={i}
          className="timeclock-editor-row"
          role="group"
          aria-label={`Break ${String(i + 1)}`}
        >
          <label className="reports-date">
            Kind
            <select
              value={b.kind}
              onChange={(e) => {
                setBreak(i, { kind: e.target.value === 'REST' ? 'REST' : 'MEAL' });
              }}
            >
              <option value="MEAL">Meal (unpaid)</option>
              <option value="REST">Rest (paid)</option>
            </select>
          </label>
          <label className="reports-date">
            Start
            <input
              type="datetime-local"
              value={b.startAt}
              onChange={(e) => {
                setBreak(i, { startAt: e.target.value });
              }}
            />
          </label>
          <label className="reports-date">
            End
            <input
              type="datetime-local"
              value={b.endAt}
              onChange={(e) => {
                setBreak(i, { endAt: e.target.value });
              }}
            />
          </label>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              set({ breaks: draft.breaks.filter((_, j) => j !== i) });
            }}
          >
            Remove break
          </button>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-small"
        onClick={() => {
          set({ breaks: [...draft.breaks, { kind: 'MEAL', startAt: '', endAt: '' }] });
        }}
      >
        Add a break
      </button>
      <label className="reports-date">
        Reason (kept with the change)
        <input
          type="text"
          maxLength={200}
          value={draft.reason}
          onChange={(e) => {
            set({ reason: e.target.value });
          }}
        />
      </label>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <div className="timeclock-editor-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}
