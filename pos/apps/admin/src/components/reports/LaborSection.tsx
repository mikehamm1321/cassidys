import { useQuery } from '@tanstack/react-query';
import { getLaborReport } from '../../api/labor';
import { describeError } from '../../state/useMenuEditor';
import { dollars } from '../../model/money';
import { formatShopDayTime, getShopTime } from '../../model/shop-time';
import { InfoTip } from './charts';
import { LaborDetailSection, LaborHourlySection } from './LaborDetailSection';

const hoursText = (minutes: number) =>
  `${String(Math.floor(minutes / 60))}:${String(minutes % 60).padStart(2, '0')}`;
const percentText = (bps: number | null) => (bps === null ? '—' : `${(bps / 100).toFixed(1)}%`);
const clockText = (iso: string) => formatShopDayTime(iso, getShopTime().timeZone);

/**
 * M9-T09: labor % by business day: time-clock hours at each person's rate (overtime 1.5×,
 * double time 2×) against net sales. Daily totals only; rates are on the owner's Pay rates
 * tab. Hours by someone with no rate are named, never quietly costed at nothing.
 */
export function LaborDaily({ from, to }: { from: string; to: string }) {
  const labor = useQuery({
    queryKey: ['labor-report', from, to],
    queryFn: () => getLaborReport(from, to),
    retry: false,
  });
  return (
    <section className="reports-section" aria-labelledby="reports-labor">
      <div className="reports-section-head">
        <h3 id="reports-labor">Labor</h3>
        <InfoTip term="Labor" define="labor" />
      </div>
      {labor.isPending && <p className="loading">Loading labor…</p>}
      {labor.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load labor: {describeError(labor.error)}
        </div>
      )}
      {labor.data !== undefined && (
        <>
          {labor.data.totals.missingRates.length > 0 && (
            <div className="banner banner-info" role="status">
              No pay rate for {labor.data.totals.missingRates.join(', ')}: their{' '}
              {hoursText(labor.data.totals.unpricedMinutes)} hours are not in the labor cost (days
              marked *). Set rates on the Pay rates tab.
            </div>
          )}
          {labor.data.openShifts.length > 0 && (
            <div className="banner banner-info" role="status" aria-label="Still clocked in">
              Still clocked in:{' '}
              {labor.data.openShifts.map((s) => `${s.name} since ${clockText(s.since)}`).join(', ')}
              . Their time is counted up to now; fix a forgotten clock-out on the Time clock tab.
            </div>
          )}
          <div className="table-scroll">
            <table className="grid-table reports-table">
              <thead>
                <tr>
                  <th scope="col">Day</th>
                  <th scope="col" className="num">
                    Hours
                  </th>
                  <th scope="col" className="num">
                    Labor
                  </th>
                  <th scope="col" className="num">
                    Net sales
                  </th>
                  <th scope="col" className="num">
                    Labor %
                  </th>
                </tr>
              </thead>
              <tbody>
                {labor.data.days.map((d) => (
                  <tr key={d.date}>
                    <td>{d.date}</td>
                    <td className="num">{hoursText(d.workedMinutes)}</td>
                    <td className="num">
                      {dollars(d.laborCents)}
                      {d.unpricedMinutes > 0 && (
                        <span title={`${hoursText(d.unpricedMinutes)} hours with no pay rate`}>
                          {' '}
                          *
                        </span>
                      )}
                    </td>
                    <td className="num">{dollars(d.netSalesCents)}</td>
                    <td className="num">{percentText(d.laborBps)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Total</th>
                  <td className="num">{hoursText(labor.data.totals.workedMinutes)}</td>
                  <td className="num">{dollars(labor.data.totals.laborCents)}</td>
                  <td className="num">{dollars(labor.data.totals.netSalesCents)}</td>
                  <td className="num">{percentText(labor.data.totals.laborBps)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="muted">{labor.data.excludes}</p>
        </>
      )}
    </section>
  );
}

/**
 * The Labor tab. With the pay-rate right (the owner): the daily table, then labor against
 * sales by hour. With the time-clock right (managers): the schedule against worked, this
 * week's overtime and the punch edits, which show minutes only, never pay.
 */
export function LaborSection({
  from,
  to,
  today,
  showLabor = true,
  showTime = false,
}: {
  from: string;
  to: string;
  today?: string;
  showLabor?: boolean;
  showTime?: boolean;
}) {
  return (
    <>
      {showLabor && <LaborDaily from={from} to={to} />}
      {showLabor && <LaborHourlySection from={from} to={to} />}
      {showTime && <LaborDetailSection from={from} to={to} today={today ?? to} />}
    </>
  );
}
