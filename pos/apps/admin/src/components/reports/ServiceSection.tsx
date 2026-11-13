import { useQuery } from '@tanstack/react-query';
import type { ServiceReport } from '@cassidys/contracts';
import { getServiceReport } from '../../api/report-service';
import { describeError } from '../../state/useMenuEditor';
import { ColumnChart, Panel, Stat, minutesText, percentText } from './charts';
import { CsvButton } from './CsvButton';
import { Compared } from './Compared';

/** Seconds as the kit's minutes text ("12 min"); a missing figure as a dash. */
const mins = (seconds: number | null) => minutesText(seconds === null ? null : seconds / 60);

/** 18 → "6 PM", 0 → "12 AM". */
function hourText(hour: number): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${String(h)} ${hour < 12 ? 'AM' : 'PM'}`;
}

const orders = (n: number) => `${String(n)} ${n === 1 ? 'order' : 'orders'}`;

/**
 * Wave 10: how fast the kitchen and the drivers are, on the Reports view. Draws nothing
 * when nothing in the range could be timed.
 */
export function ServiceSection({ from, to }: { from: string; to: string }) {
  const service = useQuery({
    queryKey: ['service-report', from, to],
    queryFn: () => getServiceReport(from, to),
    retry: false,
  });
  if (service.isPending) return <p className="loading">Loading kitchen and delivery times…</p>;
  if (service.error !== null)
    return (
      <div className="banner banner-error" role="alert">
        Could not load kitchen and delivery times: {describeError(service.error)}
      </div>
    );
  return <ServiceReportView report={service.data} />;
}

function ServiceReportView({ report }: { report: ServiceReport }) {
  const { kitchen, delivery, drivers } = report;
  const deliveries = delivery?.deliveries ?? 0;
  if (kitchen.orders === 0 && deliveries === 0) return null;
  return (
    <>
      <Panel
        id="reports-service"
        title="Kitchen and delivery times"
        note="Kitchen time runs from the moment an order is sent to the kitchen until it is marked ready. Door to door runs from sent until the driver marks it delivered. Orders taken for later count from when they were sent."
      >
        <dl className="reports-totals" aria-label="Kitchen and delivery times">
          {kitchen.orders > 0 && (
            <Stat
              label="Kitchen time"
              value={mins(kitchen.medianSeconds)}
              foot={`9 in 10 within ${mins(kitchen.p90Seconds)}`}
            />
          )}
          {delivery !== null && deliveries > 0 && (
            <>
              <Stat
                label="Door to door"
                value={mins(delivery.doorMedianSeconds)}
                foot={`9 in 10 within ${mins(delivery.doorP90Seconds)}`}
              />
              <Stat
                label="Late deliveries"
                value={String(delivery.late)}
                foot={`${percentText(delivery.lateBps)} took over ${mins(delivery.lateThresholdSeconds)}`}
              />
              <Stat
                label="On the road"
                value={mins(delivery.roadMedianSeconds)}
                foot={`Waiting for a driver: ${mins(delivery.waitMedianSeconds)}`}
              />
            </>
          )}
        </dl>
        <Compared
          comparison={report.comparison}
          items={[
            { key: 'kitchenMedianSeconds', label: 'Kitchen time', goodWhenUp: false },
            { key: 'doorMedianSeconds', label: 'Door to door', goodWhenUp: false },
            { key: 'roadMedianSeconds', label: 'On the road', goodWhenUp: false },
            { key: 'lateDeliveries', label: 'Over 45 min door to door', goodWhenUp: false },
          ]}
        />
        {(kitchen.notMeasured > 0 || (delivery?.notMeasured ?? 0) > 0) && (
          <p className="muted">
            {kitchen.notMeasured > 0 &&
              `${orders(kitchen.notMeasured)} never marked ready are not in the kitchen time. `}
            {(delivery?.notMeasured ?? 0) > 0 &&
              `${orders(delivery?.notMeasured ?? 0)} for delivery never marked delivered are not in the delivery times.`}
          </p>
        )}
      </Panel>
      {kitchen.byHour.length > 0 && (
        <Panel
          id="reports-service-hours"
          title="Kitchen time by hour"
          actions={
            <CsvButton
              report="service"
              file="kitchen"
              title="Kitchen times"
              from={report.from}
              to={report.to}
            />
          }
          note="The middle kitchen time of the orders sent in each hour, from sent until marked ready."
        >
          <ColumnChart
            points={kitchen.byHour.map((h) => ({
              label: hourText(h.hour),
              value: (h.medianSeconds ?? 0) / 60,
              tip: `${hourText(h.hour)} · ${orders(h.orders)} · median ${mins(h.medianSeconds)} · 9 in 10 within ${mins(h.p90Seconds)}`,
            }))}
          />
          <details>
            <summary>Kitchen time by hour as a table</summary>
            <div className="table-scroll">
              <table className="grid-table reports-table">
                <thead>
                  <tr>
                    <th scope="col">Hour</th>
                    <th scope="col" className="num">
                      Orders
                    </th>
                    <th scope="col" className="num">
                      Median
                    </th>
                    <th scope="col" className="num">
                      9 in 10 within
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {kitchen.byHour.map((h) => (
                    <tr key={h.hour}>
                      <td>{hourText(h.hour)}</td>
                      <td className="num">{h.orders}</td>
                      <td className="num">{mins(h.medianSeconds)}</td>
                      <td className="num">{mins(h.p90Seconds)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </Panel>
      )}
      {drivers.length > 0 && (
        <Panel
          id="reports-service-drivers"
          title="Drivers"
          actions={
            <CsvButton
              report="service"
              file="drivers"
              title="Drivers"
              from={report.from}
              to={report.to}
            />
          }
          note="Deliveries each driver marked delivered. On the road runs from leaving the shop until delivered; door to door from sent to the kitchen until delivered."
        >
          <div className="table-scroll">
            <table className="grid-table reports-table">
              <thead>
                <tr>
                  <th scope="col">Driver</th>
                  <th scope="col" className="num">
                    Deliveries
                  </th>
                  <th scope="col" className="num">
                    On the road
                  </th>
                  <th scope="col" className="num">
                    Door to door
                  </th>
                </tr>
              </thead>
              <tbody>
                {drivers.map((d) => (
                  <tr key={d.employeeId}>
                    <td>{d.name}</td>
                    <td className="num">{d.deliveries}</td>
                    <td className="num">{mins(d.roadMedianSeconds)}</td>
                    <td className="num">{mins(d.doorMedianSeconds)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </>
  );
}
