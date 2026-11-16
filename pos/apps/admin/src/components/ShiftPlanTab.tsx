import { useRef, useState, type CSSProperties } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  PlannedShift,
  ShiftPlanConflict,
  ShiftPlanWeek,
  UnavailableTimeEntry,
  UnavailableTimeInput,
} from '@cassidys/contracts';
import { addDays, businessDate } from '../api/reports';
import { weekStart } from '../api/time-clock';
import {
  addPlannedShift,
  changePlannedShift,
  clockLabel,
  dayHead,
  deletePlannedShift,
  getPlanWeek,
  publishPlanWeek,
  setUnavailable,
} from '../api/shift-plan';
import { formatBusinessWeekday } from '../model/shop-time';
import { describeError } from '../state/useMenuEditor';
import { useUnsavedChanges, useUnsavedWork } from '../state/unsaved';
import { ConfirmDialog } from './ConfirmDialog';
import { StaffingSuggestions } from './StaffingSuggestions';

type Person = ShiftPlanWeek['employees'][number];
type Editing =
  | { kind: 'new'; employeeId: string; date: string }
  | { kind: 'shift'; shift: PlannedShift }
  | { kind: 'unavailable'; person: Person };

/** The open editor's unsaved work (one editor at a time), for the question when it is replaced. */
const EDITOR = { group: 'schedule-editor' } as const;

/** One editor per shift, per empty day and per person's times. */
function editorKey(e: Editing): string {
  switch (e.kind) {
    case 'shift':
      return e.shift.id;
    case 'new':
      return `${e.employeeId}-${e.date}`;
    case 'unavailable':
      return `unavailable-${e.person.id}`;
  }
}

/** "16:00" → "4:00 PM" (minutes always shown, for a sentence that is read back). */
function clockText(time: string): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour)}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const newKey = () => crypto.randomUUID();

// The grid scrolls sideways inside its box on a narrow screen, never the page (1024 px).
const gridBox: CSSProperties = { overflowX: 'auto' };
const cell: CSSProperties = { verticalAlign: 'top', minWidth: 104, padding: 4 };
const shiftButton: CSSProperties = {
  display: 'block',
  width: '100%',
  marginBottom: 4,
  textAlign: 'left',
  whiteSpace: 'normal',
};

/**
 * M9-T09a: planning staff shifts ahead (TIME_MANAGE). One workweek at a time, people down
 * and days across. Add or change a shift, set when someone cannot work, read the warnings
 * and publish the week. Warnings never stop a save; publishing with warnings asks first.
 * A plan only: nothing here changes the time clock or payroll.
 */
export function ShiftPlanTab({ now = () => new Date() }: { now?: () => Date }) {
  const thisWeek = weekStart(businessDate(now()));
  // Planning is mostly for next week, so it opens there.
  const [from, setFrom] = useState(addDays(thisWeek, 7));
  const week = useQuery({
    queryKey: ['shift-plan', from],
    queryFn: () => getPlanWeek(from),
    retry: false,
  });
  const [editing, setEditing] = useState<Editing | undefined>(undefined);
  const unsaved = useUnsavedChanges();
  const days = Array.from({ length: 7 }, (_, i) => addDays(from, i));
  // Another week or another shift replaces the editor that is open: what is typed in it
  // asks first.
  const go = (start: string) => {
    unsaved.leave(EDITOR, () => {
      setEditing(undefined);
      setFrom(start);
    });
  };
  const edit = (next: Editing) => {
    if (editing !== undefined && editorKey(editing) === editorKey(next)) return;
    unsaved.leave(EDITOR, () => {
      setEditing(next);
    });
  };

  return (
    <section className="reports" aria-labelledby="shiftplan-title">
      <div className="reports-head">
        <h2 id="shiftplan-title">Schedule</h2>
        <p className="muted">
          Plan who works when. Staff see a week only once you publish it. Planned hours are not paid
          hours: pay comes from the time clock.
        </p>
      </div>
      <div className="reports-range" role="group" aria-label="Week">
        <button
          type="button"
          className="btn"
          onClick={() => {
            go(addDays(from, -7));
          }}
        >
          ← Previous week
        </button>
        <button
          type="button"
          className={`btn${from === thisWeek ? ' btn-selected' : ''}`}
          aria-pressed={from === thisWeek}
          onClick={() => {
            go(thisWeek);
          }}
        >
          This week
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            go(addDays(from, 7));
          }}
        >
          Next week →
        </button>
        <span className="timeclock-week" aria-live="polite">
          {dayHead(from)} to {dayHead(addDays(from, 6))}
        </span>
      </div>
      {week.isPending && <p className="loading">Loading the schedule…</p>}
      {week.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load the schedule: {describeError(week.error)}
        </div>
      )}
      {week.data !== undefined && (
        <>
          <PublishBar week={week.data} />
          <Warnings conflicts={week.data.conflicts} />
          <div style={gridBox}>
            <table className="reports-table" aria-label="Shifts this week">
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  {days.map((d) => (
                    <th key={d} scope="col">
                      {dayHead(d)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {week.data.employees.map((p) => (
                  <PersonRow key={p.id} person={p} days={days} week={week.data} onEdit={edit} />
                ))}
              </tbody>
            </table>
          </div>
          <StaffingSuggestions weekStart={from} />
          {editing?.kind === 'unavailable' && (
            <UnavailableEditor
              key={editing.person.id}
              person={editing.person}
              current={week.data.unavailable.filter((u) => u.employeeId === editing.person.id)}
              weekFrom={from}
              onClose={() => {
                setEditing(undefined);
              }}
            />
          )}
          {editing !== undefined && editing.kind !== 'unavailable' && (
            <ShiftEditor
              key={editorKey(editing)}
              editing={editing}
              week={week.data}
              onClose={() => {
                setEditing(undefined);
              }}
            />
          )}
        </>
      )}
    </section>
  );
}

function PersonRow({
  person,
  days,
  week,
  onEdit,
}: {
  person: Person;
  days: string[];
  week: ShiftPlanWeek;
  onEdit: (e: Editing) => void;
}) {
  const warned = new Set(week.conflicts.flatMap((c) => [c.shiftId, c.otherShiftId ?? '']));
  return (
    <tr>
      <th scope="row" style={cell}>
        {person.displayName}
        {!person.active && <span className="muted"> (inactive)</span>}
        <button
          type="button"
          className="btn btn-small"
          style={shiftButton}
          aria-label={`When ${person.displayName} cannot work`}
          onClick={() => {
            onEdit({ kind: 'unavailable', person });
          }}
        >
          Can&rsquo;t work…
        </button>
      </th>
      {days.map((d) => (
        <td key={d} style={cell}>
          {week.shifts
            .filter((s) => s.employeeId === person.id && s.date === d)
            .map((s) => (
              <button
                key={s.id}
                type="button"
                className="btn btn-small"
                style={shiftButton}
                aria-label={`${person.displayName} ${dayHead(d)} ${clockLabel(s.start)} to ${clockLabel(s.end)}${s.state === 'DRAFT' ? ', not published' : ''}${warned.has(s.id) ? ', has a warning' : ''}`}
                onClick={() => {
                  onEdit({ kind: 'shift', shift: s });
                }}
              >
                {warned.has(s.id) && <span aria-hidden="true">⚠ </span>}
                {clockLabel(s.start)}–{clockLabel(s.end)}
                {s.overnight && <span className="muted"> (next day)</span>}
                {s.role !== null && <span className="muted"> · {s.role}</span>}
                {s.state === 'DRAFT' && <span className="muted"> · draft</span>}
              </button>
            ))}
          <button
            type="button"
            className="btn btn-small"
            style={shiftButton}
            aria-label={`Add a shift for ${person.displayName} on ${dayHead(d)}`}
            onClick={() => {
              onEdit({ kind: 'new', employeeId: person.id, date: d });
            }}
          >
            +
          </button>
        </td>
      ))}
    </tr>
  );
}

function Warnings({ conflicts }: { conflicts: ShiftPlanConflict[] }) {
  if (conflicts.length === 0) return <p className="muted">No warnings this week.</p>;
  return (
    <section className="timeclock-flags" aria-label="Warnings">
      <strong>
        {conflicts.length === 1 ? '1 warning' : `${String(conflicts.length)} warnings`} (they do not
        stop you saving):
      </strong>
      <ul>
        {conflicts.map((c, i) => (
          <li key={`${c.code}-${c.shiftId}-${String(i)}`}>{c.message}</li>
        ))}
      </ul>
    </section>
  );
}

function PublishBar({ week }: { week: ShiftPlanWeek }) {
  const client = useQueryClient();
  const key = useRef<string | undefined>(undefined);
  const [confirm, setConfirm] = useState<ShiftPlanConflict[] | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [done, setDone] = useState(false);

  const publish = (acknowledge: boolean) => {
    // One key per publish: a retry after a dropped answer cannot publish twice.
    key.current ??= newKey();
    setBusy(true);
    setError(undefined);
    publishPlanWeek(week.weekStart, acknowledge, key.current)
      .then(async (result) => {
        if (result.kind === 'warnings') {
          setConfirm(result.conflicts);
          return;
        }
        key.current = undefined;
        setConfirm(undefined);
        setDone(true);
        await client.invalidateQueries({ queryKey: ['shift-plan', week.weekStart] });
      })
      .catch((cause: unknown) => {
        setError(describeError(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };
  const status =
    week.published === null
      ? 'Not published yet.'
      : `Published ${new Date(week.published.at).toLocaleString('en-US', {
          weekday: 'short',
          month: 'numeric',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })} by ${week.published.byName}.`;
  const waiting =
    week.draftCount === 0
      ? ''
      : ` ${week.draftCount === 1 ? '1 shift' : `${String(week.draftCount)} shifts`} not published yet.`;

  return (
    <div className="reports-section" role="group" aria-label="Publish">
      <div className="reports-section-head">
        <span role="status">
          {status}
          {waiting}
        </span>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || week.draftCount === 0}
          onClick={() => {
            setDone(false);
            publish(false);
          }}
        >
          {busy ? 'Publishing…' : 'Publish week'}
        </button>
      </div>
      {done && week.draftCount === 0 && <p role="status">Published. Staff can see this week.</p>}
      {confirm !== undefined && (
        <div className="banner banner-error" role="alertdialog" aria-label="Publish with warnings">
          <p>
            This week has{' '}
            {confirm.length === 1 ? '1 warning' : `${String(confirm.length)} warnings`}. Publish
            anyway?
          </p>
          <ul>
            {confirm.map((c, i) => (
              <li key={`${c.code}-${String(i)}`}>{c.message}</li>
            ))}
          </ul>
          <div className="timeclock-editor-row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                publish(true);
              }}
            >
              Publish anyway
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                key.current = undefined;
                setConfirm(undefined);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          Could not publish: {error}
        </div>
      )}
    </div>
  );
}

function ShiftEditor({
  editing,
  week,
  onClose,
}: {
  editing: Exclude<Editing, { kind: 'unavailable' }>;
  week: ShiftPlanWeek;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const shift = editing.kind === 'shift' ? editing.shift : undefined;
  const [opened] = useState(() => ({
    employeeId: shift?.employeeId ?? (editing.kind === 'new' ? editing.employeeId : ''),
    date: shift?.date ?? (editing.kind === 'new' ? editing.date : week.weekStart),
    start: shift?.start ?? '',
    end: shift?.end ?? '',
    role: shift?.role ?? '',
    note: shift?.note ?? '',
  }));
  const [draft, setDraft] = useState(opened);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // The same Save sent again (a double press, a retry) reuses its key, so it adds one shift.
  const sent = useRef<{ key: string; body: string } | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const days = Array.from({ length: 7 }, (_, i) => addDays(week.weekStart, i));
  const name = week.employees.find((e) => e.id === draft.employeeId)?.displayName ?? 'someone';
  const title = shift === undefined ? `Add a shift for ${name}` : `Change ${name}'s shift`;
  const openedName =
    week.employees.find((e) => e.id === opened.employeeId)?.displayName ?? 'someone';
  // Changed from what was opened (typed and put back is not a change); saved or deleted
  // closes the editor, Cancel throws it away.
  useUnsavedWork(
    JSON.stringify(draft) === JSON.stringify(opened)
      ? undefined
      : shift === undefined
        ? `the new shift for ${openedName}`
        : `the shift for ${openedName} on ${formatBusinessWeekday(opened.date)}`,
    EDITOR,
  );
  const set = (patch: Partial<typeof draft>) => {
    setDraft({ ...draft, ...patch });
  };
  const finish = async () => {
    await client.invalidateQueries({ queryKey: ['shift-plan', week.weekStart] });
    onClose();
  };
  const run = (work: Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    work
      .then(finish)
      .catch((cause: unknown) => {
        setError(describeError(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const save = () => {
    if (busy) return;
    if (draft.start === '' || draft.end === '') {
      setError('Enter a start and an end time');
      return;
    }
    if (draft.start === draft.end) {
      setError('The start and end must differ');
      return;
    }
    const body = {
      employeeId: draft.employeeId,
      date: draft.date,
      start: draft.start,
      end: draft.end,
      role: draft.role.trim() === '' ? null : draft.role.trim(),
      note: draft.note.trim() === '' ? null : draft.note.trim(),
    };
    if (shift !== undefined) {
      run(changePlannedShift(shift.id, { ...body, expectedRevision: shift.revision }));
      return;
    }
    const text = JSON.stringify(body);
    if (sent.current?.body !== text) sent.current = { key: newKey(), body: text };
    run(addPlannedShift(body, sent.current.key));
  };

  return (
    <form
      className="timeclock-editor"
      aria-label={title}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <h4>{title}</h4>
      {shift?.state === 'PUBLISHED' && (
        <p className="muted">
          This week is published: staff see a change at once, and it is kept on the change log.
        </p>
      )}
      <div className="timeclock-editor-row">
        <label className="reports-date">
          Person
          <select
            value={draft.employeeId}
            onChange={(e) => {
              set({ employeeId: e.target.value });
            }}
          >
            {week.employees.map((p) => (
              <option key={p.id} value={p.id}>
                {p.displayName}
                {p.active ? '' : ' (inactive)'}
              </option>
            ))}
          </select>
        </label>
        <label className="reports-date">
          Day
          <select
            value={draft.date}
            onChange={(e) => {
              set({ date: e.target.value });
            }}
          >
            {days.map((d) => (
              <option key={d} value={d}>
                {dayHead(d)}
              </option>
            ))}
          </select>
        </label>
        <label className="reports-date">
          Start
          <input
            type="time"
            autoFocus
            value={draft.start}
            onChange={(e) => {
              set({ start: e.target.value });
            }}
          />
        </label>
        <label className="reports-date">
          End (earlier than the start: next day)
          <input
            type="time"
            value={draft.end}
            onChange={(e) => {
              set({ end: e.target.value });
            }}
          />
        </label>
      </div>
      <div className="timeclock-editor-row">
        <label className="reports-date">
          Job (optional)
          <input
            type="text"
            maxLength={40}
            value={draft.role}
            onChange={(e) => {
              set({ role: e.target.value });
            }}
          />
        </label>
        <label className="reports-date">
          Note (optional)
          <input
            type="text"
            maxLength={200}
            value={draft.note}
            onChange={(e) => {
              set({ note: e.target.value });
            }}
          />
        </label>
      </div>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <div className="timeclock-editor-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        {shift !== undefined && (
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => {
              setConfirmDelete(true);
            }}
          >
            Delete shift
          </button>
        )}
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
      {shift !== undefined && confirmDelete && (
        // Deleted on the hub at once (no draft to undo it in), so it asks first; Cancel has
        // the focus, so Enter keeps the shift.
        <ConfirmDialog
          title="Delete this shift?"
          description={`${shiftOwner(week, shift)}, ${formatBusinessWeekday(shift.date)} ${clockText(shift.start)} to ${clockText(shift.end)}`}
          confirmLabel="Delete shift"
          onCancel={() => {
            setConfirmDelete(false);
          }}
          onConfirm={() => {
            setConfirmDelete(false);
            run(deletePlannedShift(shift.id, shift.revision));
          }}
        />
      )}
    </form>
  );
}

const shiftOwner = (week: ShiftPlanWeek, shift: PlannedShift): string =>
  week.employees.find((e) => e.id === shift.employeeId)?.displayName ?? 'Someone';

interface UnavailableDraft {
  repeat: 'WEEKLY' | 'DATE';
  weekday: number;
  date: string;
  allDay: boolean;
  start: string;
  end: string;
  note: string;
}

function toDraft(u: UnavailableTimeEntry, fallbackDate: string): UnavailableDraft {
  return {
    repeat: u.date === null ? 'WEEKLY' : 'DATE',
    weekday: u.weekday ?? 0,
    date: u.date ?? fallbackDate,
    allDay: u.start === null,
    start: u.start ?? '',
    end: u.end ?? '',
    note: u.note ?? '',
  };
}

function UnavailableEditor({
  person,
  current,
  weekFrom,
  onClose,
}: {
  person: Person;
  current: UnavailableTimeEntry[];
  weekFrom: string;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [opened] = useState<UnavailableDraft[]>(() => current.map((u) => toDraft(u, weekFrom)));
  const [rows, setRows] = useState<UnavailableDraft[]>(opened);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const title = `When ${person.displayName} cannot work`;
  useUnsavedWork(
    JSON.stringify(rows) === JSON.stringify(opened)
      ? undefined
      : `the times ${person.displayName} cannot work`,
    EDITOR,
  );
  const setRow = (i: number, patch: Partial<UnavailableDraft>) => {
    setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  };

  const save = () => {
    const entries: UnavailableTimeInput[] = [];
    for (const r of rows) {
      if (!r.allDay && (r.start === '' || r.end === '' || r.start === r.end)) {
        setError('Give each time a start and a different end, or tick All day');
        return;
      }
      entries.push({
        weekday: r.repeat === 'WEEKLY' ? r.weekday : null,
        date: r.repeat === 'DATE' ? r.date : null,
        start: r.allDay ? null : r.start,
        end: r.allDay ? null : r.end,
        note: r.note.trim() === '' ? null : r.note.trim(),
      });
    }
    setBusy(true);
    setError(undefined);
    setUnavailable(person.id, entries)
      .then(async () => {
        await client.invalidateQueries({ queryKey: ['shift-plan', weekFrom] });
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
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <h4>{title}</h4>
      {rows.length === 0 && <p className="muted">No times set: can work any time.</p>}
      {rows.map((r, i) => (
        <div
          key={i}
          className="timeclock-editor-row"
          role="group"
          aria-label={`Time ${String(i + 1)}`}
        >
          <label className="reports-date">
            Repeats
            <select
              value={r.repeat}
              onChange={(e) => {
                setRow(i, { repeat: e.target.value === 'DATE' ? 'DATE' : 'WEEKLY' });
              }}
            >
              <option value="WEEKLY">Every week</option>
              <option value="DATE">One date</option>
            </select>
          </label>
          {r.repeat === 'WEEKLY' ? (
            <label className="reports-date">
              Day
              <select
                value={r.weekday}
                onChange={(e) => {
                  setRow(i, { weekday: Number(e.target.value) });
                }}
              >
                {WEEKDAYS.map((d, n) => (
                  <option key={d} value={n}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label className="reports-date">
              Date
              <input
                type="date"
                value={r.date}
                onChange={(e) => {
                  setRow(i, { date: e.target.value });
                }}
              />
            </label>
          )}
          <label>
            <input
              type="checkbox"
              checked={r.allDay}
              onChange={(e) => {
                setRow(i, { allDay: e.target.checked });
              }}
            />{' '}
            All day
          </label>
          {!r.allDay && (
            <>
              <label className="reports-date">
                From
                <input
                  type="time"
                  value={r.start}
                  onChange={(e) => {
                    setRow(i, { start: e.target.value });
                  }}
                />
              </label>
              <label className="reports-date">
                To
                <input
                  type="time"
                  value={r.end}
                  onChange={(e) => {
                    setRow(i, { end: e.target.value });
                  }}
                />
              </label>
            </>
          )}
          <label className="reports-date">
            Note
            <input
              type="text"
              maxLength={200}
              value={r.note}
              onChange={(e) => {
                setRow(i, { note: e.target.value });
              }}
            />
          </label>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              setRows(rows.filter((_, j) => j !== i));
            }}
          >
            Remove
          </button>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-small"
        onClick={() => {
          setRows([
            ...rows,
            {
              repeat: 'WEEKLY',
              weekday: 1,
              date: weekFrom,
              allDay: true,
              start: '',
              end: '',
              note: '',
            },
          ]);
        }}
      >
        Add a time
      </button>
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
