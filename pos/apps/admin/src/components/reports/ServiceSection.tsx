import { useQuery } from '@tanstack/react-query';
import type { ServiceReport } from '@cassidys/contracts';
import { getServiceReport } from '../../api/report-service';
import { describeError } from '../../state/useMenuEditor';
import { ColumnChart, Panel, Stat, minutesText, percentText } from './charts';
import { CsvButton } from './CsvButton';
import { Compared } from './Compared';
import { DrillValue } from './DrillDialog';

/** Seconds as the kit's minutes text ("12 min"); a missing figure as a dash. */
const mins = (seconds: number | null) => minutesText(seconds === null ? null : seconds / 60);

/** 18 → "6 PM", 0 → "12 AM". */
function hourText(hour: number): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${String(h)} ${hour < 12 ? 'AM' : 'PM'}`;
}

const orders = (n: number) => `${String(n)} ${n === 1 ? 'order' : 'orders'}`;

/** Which half of the service report a tab shows: the kitchen's times or the deliveries'. */
export type ServicePart = 'kitchen' | 'delivery';

/**
 * Wave 10: how fast the kitchen (Kitchen tab) and the drivers (Delivery tab) are, on the
 * Reports view. One report from the hub; each tab draws its half and says so plainly when
 * nothing in the range could be timed.
 */
export function ServiceSection({
  from,
  to,
  part,
}: {
  from: string;
  to: string;
  part: ServicePart;
}) {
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
  return part === 'kitchen' ? (
    <KitchenView report={service.data} />
  ) : (
    <DeliveryTimesView report={service.data} />
  );
}

function KitchenView({ report }: { report: ServiceReport }) {
  const { kitchen } = report;
  if (kitchen.orders === 0)
    return <p className="reports-empty">No kitchen times to show on these dates.</p>;
  return (
    <>
      <Panel
        id="reports-service"
        title="Kitchen times"
        note="Kitchen time runs from the moment an order is sent to the kitchen until it is marked ready. Orders taken for later count from when they were sent."
      >
        <dl className="reports-totals" aria-label="Kitchen times">
          <Stat
            label="Kitchen time"
            define="kitchenTime"
            value={mins(kitchen.medianSeconds)}
            foot={`9 in 10 within ${mins(kitchen.p90Seconds)}`}
          />
        </dl>
        <Compared
          comparison={report.comparison}
          items={[{ key: 'kitchenMedianSeconds', label: 'Kitchen time', goodWhenUp: false }]}
        />
        {kitchen.notMeasured > 0 && (
          <p className="muted">
            {orders(kitchen.notMeasured)} never marked ready are not in the kitchen time.
          </p>
        )}
      </Panel>
      {kitchen.byHour.length > 0 && (
        <Panel
          id="reports-service-hours"
          title="Kitchen time by hour"
          define="kitchenByHour"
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
            label="Kitchen time by hour"
            format="minutes"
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
                      <td className="num">
                        {/* RPT-R56: the orders fired in that hour with a kitchen time. */}
                        <DrillValue
                          title={`Kitchen times, orders fired at ${hourText(h.hour)}`}
                          filters={{ kitchenHour: h.hour }}
                          empty={h.orders === 0}
                        >
                          {h.orders}
                        </DrillValue>
                      </td>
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
    </>
  );
}

function DeliveryTimesView({ report }: { report: ServiceReport }) {
  const { delivery, drivers } = report;
  const deliveries = delivery?.deliveries ?? 0;
  if (delivery === null || deliveries === 0) return null;
  return (
    <>
      <Panel
        id="reports-service"
        title="Delivery times"
        note="Door to door runs from the moment an order is sent to the kitchen until the driver marks it delivered. Orders taken for later count from when they were sent."
      >
        <dl className="reports-totals" aria-label="Delivery times">
          <Stat
            label="Door to door"
            define="doorToDoor"
            value={mins(delivery.doorMedianSeconds)}
            foot={`9 in 10 within ${mins(delivery.doorP90Seconds)}`}
          />
          <Stat
            label="Late deliveries"
            define="lateDeliveries"
            value={String(delivery.late)}
            foot={
              <>
                {`${percentText(delivery.lateBps)} took over ${mins(delivery.lateThresholdSeconds)}`}{' '}
                <DrillValue
                  title={`Deliveries over ${mins(delivery.lateThresholdSeconds)} door to door`}
                  filters={{ lateMinutes: Math.round(delivery.lateThresholdSeconds / 60) }}
                  empty={delivery.late === 0}
                  fallback={null}
                >
                  Show them
                </DrillValue>
              </>
            }
          />
          <Stat
            label="On the road"
            define="onTheRoad"
            value={mins(delivery.roadMedianSeconds)}
            foot={`Waiting for a driver: ${mins(delivery.waitMedianSeconds)}`}
          />
        </dl>
        <Compared
          comparison={report.comparison}
          items={[
            { key: 'doorMedianSeconds', label: 'Door to door', goodWhenUp: false },
            { key: 'roadMedianSeconds', label: 'On the road', goodWhenUp: false },
            { key: 'lateDeliveries', label: 'Over 45 min door to door', goodWhenUp: false },
          ]}
        />
        {delivery.notMeasured > 0 && (
          <p className="muted">
            {orders(delivery.notMeasured)} for delivery never marked delivered are not in the
            delivery times.
          </p>
        )}
      </Panel>
      {drivers.length > 0 && (
        <Panel
          id="reports-service-drivers"
          title="Drivers"
          define="serviceDrivers"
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
                    On the road (median)
                  </th>
                  <th scope="col" className="num">
                    Door to door (median)
                  </th>
                </tr>
              </thead>
              <tbody>
                {drivers.map((d) => (
                  <tr key={d.employeeId}>
                    <td>{d.name}</td>
                    <td className="num">
                      <DrillValue
                        title={`Deliveries by ${d.name}`}
                        filters={{ driver: d.employeeId }}
                        empty={d.deliveries === 0}
                      >
                        {d.deliveries}
                      </DrillValue>
                    </td>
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
