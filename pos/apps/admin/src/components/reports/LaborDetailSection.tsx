import { useId, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type {
  LaborHourlyReport,
  LaborHours,
  LaborScheduleStatus,
  TimeEditPunch,
  TimeEditRow,
} from '@cassidys/contracts';
import {
  getHubCsv,
  getLaborHourly,
  getLaborOvertime,
  getLaborSchedule,
  getTimeEdits,
} from '../../api/report-labor';
import { ApiError } from '../../api/menu-admin';
import { saveCsv } from '../../api/reports';
import { describeError } from '../../state/useMenuEditor';
import { formatShopDateTime, formatShopTime, getShopTime } from '../../model/shop-time';
import { ColumnChart, Panel, dollarsText, percentText, type ColumnPoint } from './charts';

/** Whole minutes as "8:30" (hours and minutes). */
export const hoursText = (minutes: number) =>
  `${String(Math.floor(minutes / 60))}:${String(minutes % 60).padStart(2, '0')}`;
const signedHours = (minutes: number) =>
  minutes === 0 ? '0:00' : `${minutes < 0 ? '−' : '+'}${hoursText(Math.abs(minutes))}`;
const dash = '—';

/** "18:00" as "6 PM", "18:15" as "6:15 PM". */
export function clock12(hhmm: string): string {
  const [h = '0', m = '00'] = hhmm.split(':');
  const hour = Number(h);
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const shown = hour % 12 === 0 ? 12 : hour % 12;
  return m === '00' ? `${String(shown)} ${suffix}` : `${String(shown)}:${m} ${suffix}`;
}

/** 2600 as "26%", 2650 as "26.5%". */
const targetText = (bps: number) => `${String(Math.round(bps) / 100)}%`;

/**
 * A "Download CSV" button for a table the hub builds as CSV at `path` (the labor and
 * exceptions reports; the older tables use CsvButton). The screen only saves the file.
 */
export function HubCsvButton({
  path,
  params,
  fileName,
  title,
}: {
  path: string;
  params: Record<string, string>;
  fileName: string;
  title: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <>
      <button
        type="button"
        className="btn btn-small btn-csv"
        disabled={busy}
        aria-label={`Download ${title} as CSV`}
        onClick={() => {
          setBusy(true);
          setError(undefined);
          getHubCsv(path, params)
            .then((text) => {
              saveCsv(text, fileName);
            })
            .catch((cause: unknown) => {
              setError(describeError(cause));
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        {busy ? 'Preparing…' : 'Download CSV'}
      </button>
      {error !== undefined && (
        <span className="banner banner-error" role="alert">
          Could not download: {error}
        </span>
      )}
    </>
  );
}

/** An (i) that explains with a sentence the hub sent (the (i) of definitions.ts is fixed text). */
export function RuleTip({ term, text }: { term: string; text: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <span
      className="rc-info"
      onKeyDown={(event) => {
        if (event.key === 'Escape') setOpen(false);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        className="rc-info-btn"
        aria-label={`What ${term} means`}
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        onClick={() => {
          setOpen((was) => !was);
        }}
      />
      {open && (
        <span role="tooltip" id={id} className="rc-info-pop">
          {text}
        </span>
      )}
    </span>
  );
}

/** The hub refused this report (no right): its panel is left out. */
const isRefused = (error: unknown) => error instanceof ApiError && error.status === 403;

/** What a panel shows while loading, when it failed, or nothing when the person is refused. */
function Waiting({
  query,
  what,
  children,
}: {
  query: { isPending: boolean; error: unknown };
  what: string;
  children: ReactNode;
}) {
  if (query.error !== null) {
    // Refused (no right): the panel is left out, as the delivery report is.
    if (query.error instanceof ApiError && query.error.status === 403) return null;
    return (
      <div className="banner banner-error" role="alert">
        Could not load {what}: {describeError(query.error)}
      </div>
    );
  }
  if (query.isPending) return <p className="loading">Loading {what}…</p>;
  return <>{children}</>;
}

// ---- labor against sales by hour (owner) ----------------------------------------------------

/** Labor against sales by hour or quarter-hour, with the target. Owner only (PAY_RATES_MANAGE). */
export function LaborHourlySection({ from, to }: { from: string; to: string }) {
  const [step, setStep] = useState<'60' | '15'>('60');
  const hourly = useQuery({
    queryKey: ['labor-hourly-report', from, to, step],
    queryFn: () => getLaborHourly(from, to, step),
    retry: false,
  });
  if (isRefused(hourly.error)) return null;
  const r = hourly.data;
  return (
    <Panel
      id="reports-labor-hourly"
      title="Labor against sales by hour"
      define="laborByHour"
      actions={
        <HubCsvButton
          path="/v1/reports/labor/hourly/slots.csv"
          params={{ from, to, step }}
          fileName={`labor-hourly-slots-${step}-${from}-to-${to}.csv`}
          title="Labor against sales by hour"
        />
      }
    >
      <div className="lh-controls" role="group" aria-label="Size of each row">
        {(['60', '15'] as const).map((s) => (
          <button
            key={s}
            type="button"
            className={`btn btn-small${step === s ? ' btn-selected' : ''}`}
            aria-pressed={step === s}
            onClick={() => {
              setStep(s);
            }}
          >
            {s === '60' ? 'By hour' : 'By 15 minutes'}
          </button>
        ))}
        {r !== undefined && <strong>Target {targetText(r.laborTargetBps)}</strong>}
        {r !== undefined && <RuleTip term="how overtime is placed in the hours" text={r.rule} />}
      </div>
      <Waiting query={hourly} what="labor by hour">
        {r !== undefined && <HourlyBody r={r} />}
      </Waiting>
    </Panel>
  );
}

function HourlyBody({ r }: { r: LaborHourlyReport }) {
  const target = r.laborTargetBps;
  const points: ColumnPoint[] = r.slots.map((s) => {
    const label = clock12(s.start);
    return {
      label,
      value: s.netSalesCents,
      before: s.laborCents,
      tip: `${label}: net sales ${dollarsText(s.netSalesCents)}, labor ${dollarsText(s.laborCents)}, labor ${percentText(s.laborBps)}${s.laborBps !== null && s.laborBps > target ? ', above target' : ''}`,
    };
  });
  const scale = Math.max(target * 1.5, ...r.slots.map((s) => s.laborBps ?? 0), 1);
  const bar = (bps: number) => `${String(Math.min(100, (bps / scale) * 100))}%`;
  const row = (key: string, label: ReactNode, f: typeof r.totals, foot: boolean): ReactNode => (
    <tr key={key}>
      {foot ? <th scope="row">{label}</th> : <td>{label}</td>}
      <td className="num">{hoursText(f.workedMinutes)}</td>
      <td className="num">
        {dollarsText(f.laborCents)}
        {f.unpricedMinutes > 0 && (
          <span title={`${hoursText(f.unpricedMinutes)} hours with no pay rate`}> *</span>
        )}
      </td>
      <td className="num">{dollarsText(f.netSalesCents)}</td>
      <td className="num">{f.orders}</td>
      <td className="num">
        {f.laborBps === null ? (
          dash
        ) : (
          <>
            {!foot && (
              <span className="lh-bar" aria-hidden="true">
                <span className="lh-fill" style={{ width: bar(f.laborBps) }} />
                <span className="lh-target" style={{ left: bar(target) }} />
              </span>
            )}
            {percentText(f.laborBps)}
            {f.laborBps > target && <span className="lh-above"> ▲ Above target</span>}
          </>
        )}
      </td>
      <td className="num">
        {f.salesPerLaborHourCents === null ? dash : dollarsText(f.salesPerLaborHourCents)}
      </td>
      <td className="num">
        {f.ordersPerLaborHourHundredths === null
          ? dash
          : (f.ordersPerLaborHourHundredths / 100).toFixed(2)}
      </td>
      <td className="num">
        {f.laborCentsPerOrder === null ? dash : dollarsText(f.laborCentsPerOrder)}
      </td>
    </tr>
  );
  return (
    <>
      <p className="lh-status muted">
        Labor % is in the table below; the tick on each bar is the target, {targetText(target)}.
      </p>
      <ColumnChart
        points={points}
        format="money"
        legend={['Net sales', 'Labor']}
        label="Net sales and labor by hour"
      />
      {r.untimed.orders > 0 && (
        <p className="banner banner-info lh-status" role="status">
          {r.untimed.orders} {r.untimed.orders === 1 ? 'order' : 'orders'} (
          {dollarsText(r.untimed.netSalesCents)}) have no record of when they were sent. They are in
          the totals but in no hour.
        </p>
      )}
      {r.missingRates.length > 0 && (
        <p className="banner banner-info lh-status" role="status">
          No pay rate for {r.missingRates.join(', ')}: their hours are not in the labor cost (marked
          *). Set rates on the Pay rates tab.
        </p>
      )}
      {r.openShifts.length > 0 && (
        <p className="banner banner-info lh-status" role="status" aria-label="Still clocked in">
          Still clocked in:{' '}
          {r.openShifts
            .map((s) => `${s.name} since ${formatShopTime(s.since, getShopTime().timeZone)}`)
            .join(', ')}
          . Their time is counted up to now.
        </p>
      )}
      <div className="table-scroll">
        <table className="grid-table reports-table" aria-label="Labor against sales by hour">
          <thead>
            <tr>
              <th scope="col">{r.stepMinutes === 60 ? 'Hour' : 'Quarter hour'}</th>
              <th scope="col" className="num">
                Hours worked
              </th>
              <th scope="col" className="num">
                Labor
              </th>
              <th scope="col" className="num">
                Net sales
              </th>
              <th scope="col" className="num">
                Orders
              </th>
              <th scope="col" className="num">
                Labor % (target {targetText(target)})
              </th>
              <th scope="col" className="num">
                Sales per labor hour
              </th>
              <th scope="col" className="num">
                Orders per labor hour
              </th>
              <th scope="col" className="num">
                Labor cost per order
              </th>
            </tr>
          </thead>
          <tbody>
            {r.slots.map((s) => row(s.start, `${clock12(s.start)}–${clock12(s.end)}`, s, false))}
          </tbody>
          <tfoot>{row('total', 'Total', r.totals, true)}</tfoot>
        </table>
      </div>
      <p className="muted">{r.excludes}</p>
    </>
  );
}

// ---- scheduled against worked ---------------------------------------------------------------

const STATUS_WORDS: Record<LaborScheduleStatus, string> = {
  PLANNED_AND_WORKED: 'Worked as planned',
  UNPLANNED: 'Not on the plan',
  NOT_CLOCKED_IN: 'Planned, no clock-in',
  UPCOMING: 'Still to come',
};

/** Planned (published) against clocked time by day and person. Managers (TIME_MANAGE). */
export function LaborScheduleSection({ from, to }: { from: string; to: string }) {
  const schedule = useQuery({
    queryKey: ['labor-schedule-report', from, to],
    queryFn: () => getLaborSchedule(from, to),
    retry: false,
  });
  if (isRefused(schedule.error)) return null;
  const r = schedule.data;
  return (
    <Panel
      id="reports-labor-schedule"
      title="Scheduled against worked"
      define="laborSchedule"
      actions={
        <>
          <HubCsvButton
            path="/v1/reports/labor/schedule/people.csv"
            params={{ from, to }}
            fileName={`labor-schedule-people-${from}-to-${to}.csv`}
            title="Scheduled against worked by person"
          />
          <HubCsvButton
            path="/v1/reports/labor/schedule/days.csv"
            params={{ from, to }}
            fileName={`labor-schedule-days-${from}-to-${to}.csv`}
            title="Scheduled against worked by day"
          />
        </>
      }
    >
      <Waiting query={schedule} what="the schedule">
        {r !== undefined &&
          (r.rows.length === 0 ? (
            <p className="muted">Nothing planned or worked on these dates.</p>
          ) : (
            <>
              <p className="lh-status muted">
                {r.totals.unplanned} not on the plan, {r.totals.notClockedIn} planned with no
                clock-in.
              </p>
              <div className="table-scroll">
                <table className="grid-table reports-table">
                  <thead>
                    <tr>
                      <th scope="col">Day</th>
                      <th scope="col">Person</th>
                      <th scope="col" className="num">
                        Planned
                      </th>
                      <th scope="col" className="num">
                        Worked
                      </th>
                      <th scope="col" className="num">
                        Difference
                      </th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  {r.days
                    .filter((d) => r.rows.some((x) => x.date === d.date))
                    .map((d) => (
                      <tbody key={d.date}>
                        {r.rows
                          .filter((x) => x.date === d.date)
                          .map((x) => (
                            <tr key={`${x.date}-${x.employee.id}`}>
                              <td>{x.date}</td>
                              <td>{x.employee.displayName}</td>
                              <td className="num">{hoursText(x.plannedMinutes)}</td>
                              <td className="num">{hoursText(x.workedMinutes)}</td>
                              <td className="num">{signedHours(x.differenceMinutes)}</td>
                              <td>{STATUS_WORDS[x.status]}</td>
                            </tr>
                          ))}
                        <tr className="reports-subtotal">
                          <th scope="row" colSpan={2}>
                            {d.date} total
                          </th>
                          <td className="num">{hoursText(d.plannedMinutes)}</td>
                          <td className="num">{hoursText(d.workedMinutes)}</td>
                          <td className="num">{signedHours(d.differenceMinutes)}</td>
                          <td />
                        </tr>
                      </tbody>
                    ))}
                  <tfoot>
                    <tr>
                      <th scope="row" colSpan={2}>
                        All days
                      </th>
                      <td className="num">{hoursText(r.totals.plannedMinutes)}</td>
                      <td className="num">{hoursText(r.totals.workedMinutes)}</td>
                      <td className="num">{signedHours(r.totals.differenceMinutes)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            </>
          ))}
      </Waiting>
    </Panel>
  );
}

// ---- this week's overtime -------------------------------------------------------------------

const hoursCells = (h: LaborHours) => (
  <>
    <td className="num">{hoursText(h.workedMinutes)}</td>
    <td className="num">{hoursText(h.regularMinutes)}</td>
    <td className="num">{hoursText(h.overtimeMinutes)}</td>
    <td className="num">{hoursText(h.doubleTimeMinutes)}</td>
  </>
);

/** The workweek's hours so far and projected. `today` picks the week shown at first. */
export function LaborOvertimeSection({
  from,
  to,
  today,
}: {
  from: string;
  to: string;
  today: string;
}) {
  const [week, setWeek] = useState(today);
  const overtime = useQuery({
    queryKey: ['labor-overtime-report', from, to, week],
    queryFn: () => getLaborOvertime(week),
    retry: false,
  });
  if (isRefused(overtime.error)) return null;
  const r = overtime.data;
  return (
    <Panel
      id="reports-labor-overtime"
      title="This week’s overtime"
      define="laborOvertime"
      actions={
        <HubCsvButton
          path="/v1/reports/labor/overtime/people.csv"
          params={{ week }}
          fileName={`labor-overtime-people-${week}.csv`}
          title="This week’s overtime"
        />
      }
    >
      <div className="lh-controls">
        <label className="reports-date">
          Week containing
          <input
            type="date"
            value={week}
            onChange={(e) => {
              if (e.target.value !== '') setWeek(e.target.value);
            }}
          />
        </label>
      </div>
      <Waiting query={overtime} what="overtime">
        {r !== undefined &&
          (r.people.length === 0 ? (
            <p className="muted">Nobody worked or is planned this week.</p>
          ) : (
            <>
              <p className="lh-status muted">
                Week {r.weekStart} to {r.weekEnd}, counted to{' '}
                {formatShopDateTime(r.asOf, getShopTime().timeZone)}.
              </p>
              <div className="table-scroll">
                <table className="grid-table reports-table">
                  <thead>
                    <tr>
                      <th scope="col" rowSpan={2}>
                        Person
                      </th>
                      <th scope="colgroup" colSpan={4}>
                        So far
                      </th>
                      <th scope="col" rowSpan={2} className="num">
                        Planned still ahead
                      </th>
                      <th scope="colgroup" colSpan={4}>
                        Projected
                      </th>
                    </tr>
                    <tr>
                      {['Worked', 'Regular', 'Overtime', 'Double time'].map((h) => (
                        <th key={`s-${h}`} scope="col" className="num">
                          {h}
                        </th>
                      ))}
                      {['Worked', 'Regular', 'Overtime', 'Double time'].map((h) => (
                        <th key={`p-${h}`} scope="col" className="num">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {r.people.map((p) => (
                      <tr key={p.employee.id}>
                        <td>
                          {p.employee.displayName}
                          {p.clockedIn && <span className="muted"> (clocked in)</span>}
                        </td>
                        {hoursCells(p.soFar)}
                        <td className="num">{hoursText(p.plannedRemainingMinutes)}</td>
                        {hoursCells(p.projected)}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <th scope="row">Total</th>
                      {hoursCells(r.totals.soFar)}
                      <td className="num">{hoursText(r.totals.plannedRemainingMinutes)}</td>
                      {hoursCells(r.totals.projected)}
                    </tr>
                  </tfoot>
                </table>
              </div>
            </>
          ))}
      </Waiting>
    </Panel>
  );
}

// ---- time-punch edits -----------------------------------------------------------------------

function punchText(p: TimeEditPunch | null): string {
  if (p === null) return dash;
  const tz = getShopTime().timeZone;
  const meals = p.breaks.filter((b) => b.kind === 'MEAL').length;
  const rests = p.breaks.filter((b) => b.kind === 'REST').length;
  const extra = [
    meals > 0 ? `${String(meals)} meal ${meals === 1 ? 'break' : 'breaks'}` : '',
    rests > 0 ? `${String(rests)} rest ${rests === 1 ? 'break' : 'breaks'}` : '',
  ].filter((t) => t !== '');
  return `${formatShopDateTime(p.clockInAt, tz)} to ${
    p.clockOutAt === null ? 'still clocked in' : formatShopDateTime(p.clockOutAt, tz)
  }${extra.length > 0 ? ` (${extra.join(', ')})` : ''}`;
}

function EditRow({ e }: { e: TimeEditRow }) {
  return (
    <tr>
      <td>{formatShopDateTime(e.at, getShopTime().timeZone)}</td>
      <td>{e.employee.displayName}</td>
      <td>
        {e.kind === 'ADDED' ? 'Added (forgotten punch)' : 'Changed'}
        {e.status === 'REFUSED' && ' (refused)'}
      </td>
      <td>
        {punchText(e.before)} → {punchText(e.after)}
      </td>
      <td>{(e.approvedBy ?? e.requestedBy).displayName}</td>
      <td>{e.reason === '' ? dash : e.reason}</td>
    </tr>
  );
}

/** Every time-punch edit saved in the dates. Managers (TIME_MANAGE). */
export function TimeEditsSection({ from, to }: { from: string; to: string }) {
  const edits = useQuery({
    queryKey: ['time-edits-report', from, to],
    queryFn: () => getTimeEdits(from, to),
    retry: false,
  });
  if (isRefused(edits.error)) return null;
  const r = edits.data;
  return (
    <Panel
      id="reports-labor-edits"
      title="Time-punch edits"
      define="timeEdits"
      actions={
        <HubCsvButton
          path="/v1/reports/time-edits/edits.csv"
          params={{ from, to }}
          fileName={`time-edits-edits-${from}-to-${to}.csv`}
          title="Time-punch edits"
        />
      }
    >
      <Waiting query={edits} what="time-punch edits">
        {r !== undefined &&
          (r.edits.length === 0 ? (
            <p className="muted">No time punches were edited on these dates.</p>
          ) : (
            <div className="table-scroll">
              <table className="grid-table reports-table">
                <thead>
                  <tr>
                    <th scope="col">Saved</th>
                    <th scope="col">Whose punch</th>
                    <th scope="col">What</th>
                    <th scope="col">Before → after</th>
                    <th scope="col">Manager</th>
                    <th scope="col">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {r.edits.map((e) => (
                    <EditRow key={e.id} e={e} />
                  ))}
                </tbody>
              </table>
            </div>
          ))}
      </Waiting>
    </Panel>
  );
}

/** The manager's labor views: schedule, overtime and punch edits (minutes only, no pay). */
export function LaborDetailSection({
  from,
  to,
  today,
}: {
  from: string;
  to: string;
  today: string;
}) {
  return (
    <>
      <LaborScheduleSection from={from} to={to} />
      <LaborOvertimeSection from={from} to={to} today={today} />
      <TimeEditsSection from={from} to={to} />
    </>
  );
}
