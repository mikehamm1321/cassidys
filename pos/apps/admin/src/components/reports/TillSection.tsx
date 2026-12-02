import { useQuery } from '@tanstack/react-query';
import type { TillReport } from '@cassidys/contracts';
import { getTillReport } from '../../api/report-till';
import { ApiError } from '../../api/menu-admin';
import { addDays } from '../../api/reports';
import { describeError } from '../../state/useMenuEditor';
import { Panel, dollarsText } from './charts';
import { describeRange } from './dates';
import './summary-detail.css';

/** A till amount; a dash when it was not typed. */
const tillText = (cents: number | null) => (cents === null ? '—' : dollarsText(cents));

/**
 * The difference with its sign written out ("+$12.00", "−$5.00"), so it never rests on colour;
 * a dash until both tills are typed. The hub works it out; this only formats it.
 */
export function differenceText(cents: number | null): string {
  if (cents === null) return '—';
  if (cents === 0) return dollarsText(0);
  return `${cents > 0 ? '+' : '−'}${dollarsText(Math.abs(cents))}`;
}

/** The hub's missing dates (oldest first) as runs of days in a row: "Mon 23 Nov – Wed 25 Nov 2026". */
function missingText(dates: readonly string[]): string {
  const runs: { from: string; to: string }[] = [];
  for (const date of dates) {
    const last = runs.at(-1);
    if (last !== undefined && addDays(last.to, 1) === date) last.to = date;
    else runs.push({ from: date, to: date });
  }
  return runs.map((run) => describeRange(run.from, run.to)).join(', ');
}

/**
 * RPT-S4 (owner, 2026-12-01): the till on the Money & exports tab (GET /v1/reports/till), as
 * on SelbySoft's business summary: each day's opening and closing till as a manager typed them,
 * the difference (closing minus opening), who saved it and whether the day is closed; the
 * total difference; and the days with no till. Read only here: the till is typed on Daily close.
 */
export function TillSection({ from, to }: { from: string; to: string }) {
  const report = useQuery({
    queryKey: ['till-report', from, to],
    queryFn: () => getTillReport(from, to),
    retry: false,
  });
  if (report.isPending) return <p className="loading">Loading the till…</p>;
  if (report.error !== null) {
    if (report.error instanceof ApiError && report.error.status === 403) return null;
    return (
      <div className="banner banner-error" role="alert">
        Could not load the till: {describeError(report.error)}
        <button
          type="button"
          className="btn"
          onClick={() => {
            void report.refetch();
          }}
        >
          Try again
        </button>
      </div>
    );
  }
  return <Till r={report.data} />;
}

function Till({ r }: { r: TillReport }) {
  return (
    <Panel
      id="reports-till"
      title="Till"
      define="till"
      note="The cash in the register as a manager counted it on Daily close. Difference is the closing till minus the opening till: a plus means more cash was left in the register than it started the day with."
    >
      {r.days.length === 0 ? (
        <p className="muted">No till recorded on these dates.</p>
      ) : (
        <div className="table-scroll">
          <table className="grid-table reports-table">
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col" className="num">
                  Opening till
                </th>
                <th scope="col" className="num">
                  Closing till
                </th>
                <th scope="col" className="num">
                  Difference
                </th>
                <th scope="col">Saved by</th>
                <th scope="col">Day closed</th>
              </tr>
            </thead>
            <tbody>
              {r.days.map((d) => (
                <tr key={d.businessDate}>
                  <th scope="row">{describeRange(d.businessDate, d.businessDate)}</th>
                  <td className="num">{tillText(d.openingCents)}</td>
                  <td className="num">{tillText(d.closingCents)}</td>
                  <td className="num">{differenceText(d.differenceCents)}</td>
                  <td>{d.updatedByName}</td>
                  <td>{d.closed ? 'Yes' : 'Not yet'}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={3}>
                  Total difference
                </th>
                <td className="num">{differenceText(r.differenceCents)}</td>
                <td colSpan={2} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {r.missing.length > 0 && (
        <p className="till-missing" role="note">
          {`No till recorded (${r.missing.length === 1 ? '1 day' : `${String(r.missing.length)} days`}): ${missingText(r.missing)}`}
        </p>
      )}
    </Panel>
  );
}
