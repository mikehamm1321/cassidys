import { useQuery } from '@tanstack/react-query';
import type { TipsReport } from '@cassidys/contracts';
import { getTips, tipsCsv, tipsCsvName } from '../api/tips';
import { saveCsv } from '../api/reports';
import { dollars } from '../model/money';
import { describeError } from '../state/useMenuEditor';

/**
 * M6-T12d: tips by employee for the business day the daily close shows. Read-only: it shows
 * what the hub recorded and saves a CSV built from the same numbers.
 */
export function TipsPanel({ businessDate }: { businessDate: string }) {
  const tips = useQuery({
    // Under the daily close's key: when report access is refused, the tab removes every
    // 'daily-close' query, and these figures go with it.
    queryKey: ['daily-close', 'tips', businessDate],
    queryFn: () => getTips(businessDate),
    retry: false,
  });
  return (
    <section className="reports-section" aria-labelledby="close-tips">
      <div className="reports-section-head">
        <h3 id="close-tips">Tips by employee</h3>
        <button
          type="button"
          className="btn btn-small btn-csv"
          disabled={tips.data === undefined || tips.isFetching}
          onClick={() => {
            if (tips.data !== undefined) saveCsv(tipsCsv(tips.data), tipsCsvName(tips.data));
          }}
        >
          Download CSV
        </button>
      </div>
      <p className="muted">
        Only tips the POS records: cash tips drivers declare (they keep that cash) and card tips on
        delivery payments, paid out from a drawer. Tips added on the shop's card terminal are not
        recorded here.
      </p>
      {tips.isPending && <p className="loading">Loading tips…</p>}
      {tips.error !== null && (
        // A status, not an alert: the day's totals above are still correct without this.
        <div className="banner banner-error" role="status">
          Could not load tips: {describeError(tips.error)}.{' '}
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              void tips.refetch();
            }}
          >
            Try again
          </button>
        </div>
      )}
      {tips.data !== undefined && tips.error === null && <TipsTable report={tips.data} />}
    </section>
  );
}

function TipsTable({ report: r }: { report: TipsReport }) {
  if (r.employees.length === 0 && r.unassignedCardTipsCents === 0)
    return <p>No tips recorded for {r.businessDate}.</p>;
  const cells = (f: TipsReport['totals']) => (
    <>
      <td className="num">{dollars(f.cashTipsDeclaredCents)}</td>
      <td className="num">{dollars(f.cardTipsCents)}</td>
      <td className="num">{dollars(f.tipsCents)}</td>
      <td className="num">{dollars(f.cardTipsPaidCents)}</td>
      <td className="num">{dollars(f.cardTipsOwedCents)}</td>
    </>
  );
  return (
    <>
      <div className="table-scroll">
        <table className="grid-table reports-table" aria-label="Tips by employee">
          <thead>
            <tr>
              <th scope="col">Employee</th>
              <th scope="col" className="num">
                Cash tips declared
              </th>
              <th scope="col" className="num">
                Card tips
              </th>
              <th scope="col" className="num">
                Total tips
              </th>
              <th scope="col" className="num">
                Card tips paid out
              </th>
              <th scope="col" className="num">
                Card tips still owed
              </th>
            </tr>
          </thead>
          <tbody>
            {r.employees.map((e) => (
              <tr key={e.employeeId}>
                <th scope="row">{e.displayName}</th>
                {cells(e)}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total</th>
              {cells(r.totals)}
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="muted">
        Card tips belong to the day the payment was recorded. Paid out counts payouts made this day,
        for any day's tips. Still owed is what each driver is owed at the end of this day.
      </p>
      {r.unassignedCardTipsCents !== 0 && (
        <p>
          Card tips not yet given to a driver: {dollars(r.unassignedCardTipsCents)}. They go to the
          driver when the order is marked delivered.
        </p>
      )}
    </>
  );
}
