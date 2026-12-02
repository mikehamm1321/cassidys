import { useState, type CSSProperties } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { StaffingDay, StaffingHour } from '@cassidys/contracts';
import { clockLabel, dayHead } from '../api/shift-plan';
import { getStaffingWeek } from '../api/staffing';
import { describeError } from '../state/useMenuEditor';

const tableBox: CSSProperties = { overflowX: 'auto', marginBottom: 12 };

/** "6 PM", or "12 AM (night)" for an hour after midnight that still belongs to the day. */
function hourName(h: StaffingHour): string {
  const label = clockLabel(`${String(h.hour).padStart(2, '0')}:00`);
  return h.afterMidnight ? `${label} (night)` : label;
}

function shortOrOver(h: StaffingHour): string {
  if (h.difference === null) return '—';
  if (h.difference < 0) return `Short ${String(-h.difference)}`;
  if (h.difference > 0) return `Over ${String(h.difference)}`;
  return 'OK';
}

/** Hours worth a row: open, usually busy, or someone planned. */
const shown = (h: StaffingHour) =>
  h.open || h.planned > 0 || h.partlyPlanned > 0 || (h.typicalOrders ?? 0) > 0;

/**
 * M9-T11, inside the Schedule tab: "How busy is it usually?" Per day of the week shown, the
 * hours with the usual number of orders, the people that suggests, the people planned and
 * whether that is short or over, with the reasons on demand. Suggestions only: this panel
 * never adds, changes or publishes a shift and has no button that does. Closed until the
 * manager opens it, so it asks the hub nothing until then.
 */
export function StaffingSuggestions({ weekStart }: { weekStart: string }) {
  const [open, setOpen] = useState(false);
  const staffing = useQuery({
    // Under the week's key, so a saved or published shift refreshes the planned counts too.
    queryKey: ['shift-plan', weekStart, 'staffing'],
    queryFn: () => getStaffingWeek(weekStart),
    enabled: open,
    retry: false,
  });
  const data = staffing.data;

  return (
    <section aria-labelledby="staffing-title">
      <h3 id="staffing-title">
        <button
          type="button"
          className="btn"
          aria-expanded={open}
          aria-controls="staffing-panel"
          onClick={() => {
            setOpen((o) => !o);
          }}
        >
          {open ? '▾' : '▸'} How busy is it usually?
        </button>
      </h3>
      {open && (
        <div id="staffing-panel">
          {staffing.isPending && <p className="loading">Loading past orders…</p>}
          {staffing.error !== null && (
            <div className="banner banner-error" role="alert">
              Could not load the suggestions: {describeError(staffing.error)}
            </div>
          )}
          {data !== undefined && (
            <>
              <p className="muted">
                From past orders on the same weekday, last {data.settings.weeksOfHistory} weeks: one
                person for every {data.settings.ordersPerPersonHour} orders an hour, at least{' '}
                {data.settings.minimumStaff} while open. Planned counts draft and published shifts.
                A suggestion only: you decide who works.
              </p>
              {!data.hoursKnown && (
                <p className="muted">
                  Shop hours are not set on the menu, so hours that usually have orders count as
                  open.
                </p>
              )}
              {data.days.map((d) => (
                <StaffingDayTable key={d.date} day={d} />
              ))}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function StaffingDayTable({ day }: { day: StaffingDay }) {
  const [why, setWhy] = useState(false);
  const rows = day.hours.filter(shown);
  const head = dayHead(day.date);
  return (
    <div style={tableBox}>
      <h4>{head}</h4>
      {day.note !== null && <p className="muted">{day.note}</p>}
      {rows.length === 0 ? (
        <p className="muted">Closed, and nobody planned.</p>
      ) : (
        <>
          <table className="reports-table" aria-label={`How busy ${head}`}>
            <thead>
              <tr>
                <th scope="col">Hour</th>
                <th scope="col">Typical orders</th>
                <th scope="col">Suggested</th>
                <th scope="col">Planned</th>
                <th scope="col">Short or over</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((h) => (
                <tr key={h.hour}>
                  <th scope="row">{hourName(h)}</th>
                  <td>{h.typicalOrders ?? '—'}</td>
                  <td>{h.open || h.suggested === null ? (h.suggested ?? '—') : 'Closed'}</td>
                  <td>
                    {h.planned}
                    {h.partlyPlanned > 0 && ` (+${String(h.partlyPlanned)} part of the hour)`}
                  </td>
                  <td>{shortOrOver(h)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={why}
            aria-label={`Why these numbers, ${head}`}
            onClick={() => {
              setWhy((w) => !w);
            }}
          >
            {why ? 'Hide the reasons' : 'Why these numbers?'}
          </button>
          {why && (
            <ul aria-label={`Reasons ${head}`}>
              {rows.map((h) => (
                <li key={h.hour}>{h.explanation}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
