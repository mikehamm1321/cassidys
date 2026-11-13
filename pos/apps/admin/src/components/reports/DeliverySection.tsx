import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { DeliveryReport } from '@cassidys/contracts';
import { getDeliveryReport } from '../../api/report-delivery';
import { ApiError } from '../../api/menu-admin';
import { describeError } from '../../state/useMenuEditor';
import { CsvButton } from './CsvButton';
import { Panel, Stat, dollarsText, minutesText, percentText } from './charts';

const BAND: Record<string, string> = {
  UNDER_1: 'Under 1 mile',
  FROM_1_TO_2: '1 to under 2 miles',
  FROM_2_TO_3: '2 to under 3 miles',
  OVER_3: '3 miles or more',
};

/** Seconds as the kit's minutes text ("12 min"); a missing figure as a dash. */
const mins = (seconds: number | null) => minutesText(seconds === null ? null : seconds / 60);
const onTime = (bps: number | null) => (bps === null ? '—' : percentText(bps));

/** 18 → "6 PM". */
function hourText(hour: number): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${String(h)} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** "6:45 PM" in the shop's time zone. */
function clock(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(
    new Date(iso),
  );
}

/**
 * Wave 16 (w53): deliveries on the Reports view, from GET /v1/reports/delivery. Delivery
 * sales and fees; promised against delivered with the late list (order numbers only, no
 * customer); by driver, zone, distance and hour. Every number is the hub's; the screen only
 * formats them. Shows nothing for someone the hub does not let see it.
 */
export function DeliverySection({ from, to }: { from: string; to: string }) {
  const delivery = useQuery({
    queryKey: ['delivery-report', from, to],
    queryFn: () => getDeliveryReport(from, to),
    retry: false,
  });
  if (delivery.isPending) return <p className="loading">Loading deliveries…</p>;
  if (delivery.error !== null) {
    if (delivery.error instanceof ApiError && delivery.error.status === 403) return null;
    return (
      <div className="banner banner-error" role="alert">
        Could not load deliveries: {describeError(delivery.error)}
      </div>
    );
  }
  return <DeliveryView r={delivery.data} />;
}

function DeliveryView({ r }: { r: DeliveryReport }) {
  const t = r.totals;
  const p = r.promise;
  const csv = (file: string, title: string) => (
    <CsvButton report="delivery" file={file} title={title} from={r.from} to={r.to} />
  );
  return (
    <>
      <Panel
        id="reports-delivery"
        title="Deliveries"
        note="Delivery sales are after discounts, before tax and fees. On time means delivered by the time the customer was promised."
      >
        {t.deliveries === 0 ? (
          <p className="reports-empty">No deliveries on these dates.</p>
        ) : (
          <>
            <dl className="reports-totals" aria-label="Deliveries">
              <Stat label="Deliveries" value={String(t.deliveries)} />
              <Stat
                label="Delivery sales"
                value={dollarsText(t.netCents)}
                foot={`${percentText(t.shareBps)} of all sales`}
              />
              <Stat label="Delivery fees" value={dollarsText(t.feeCents)} />
              <Stat label="Average delivery ticket" value={dollarsText(t.averageCents)} />
              <Stat
                label="On time"
                value={onTime(p.onTimeBps)}
                foot={`${String(p.onTime)} of ${String(p.measured)} with a promised time`}
              />
              <Stat
                label="Average lateness"
                value={mins(p.averageLateSeconds)}
                foot={`${String(p.late)} delivered late`}
              />
            </dl>
            {p.notMeasured > 0 && (
              <p className="muted">
                {p.notMeasured === 1 ? '1 delivery' : `${String(p.notMeasured)} deliveries`} not
                delivered yet or without a promised time {p.notMeasured === 1 ? 'is' : 'are'} not in
                the on-time figures.
              </p>
            )}
          </>
        )}
      </Panel>
      {t.deliveries > 0 && (
        <>
          <Table
            id="reports-delivery-late"
            title="Late deliveries"
            note="Delivered after the promised time, the most minutes late first, 100 at most (here and in the CSV). Order numbers only."
            actions={csv('late', 'Late deliveries')}
          >
            {r.late.length === 0 ? (
              <tbody>
                <EmptyRow columns={4} text="None late." />
              </tbody>
            ) : (
              <>
                <thead>
                  <tr>
                    <th scope="col">Order</th>
                    <Num>Promised</Num>
                    <Num>Delivered</Num>
                    <Num>Minutes late</Num>
                  </tr>
                </thead>
                <tbody>
                  {r.late.map((l) => (
                    <tr key={l.orderId}>
                      <td>
                        {l.displayNumber === null ? '—' : `#${String(l.displayNumber)}`}
                        {r.from !== r.to && <span className="muted"> {l.businessDate}</span>}
                      </td>
                      <td className="num">{clock(l.promisedAt, r.timeZone)}</td>
                      <td className="num">{clock(l.deliveredAt, r.timeZone)}</td>
                      <td className="num">{l.minutesLate}</td>
                    </tr>
                  ))}
                </tbody>
              </>
            )}
          </Table>
          <Table
            id="reports-delivery-drivers"
            title="Deliveries by driver"
            note="Trips are the runs a driver went out on. On the road is from leaving the shop to delivered; door to door is from sent to the kitchen to delivered. No tips: the hub cannot tie a card tip to a driver."
            actions={csv('drivers', 'Deliveries by driver')}
          >
            <thead>
              <tr>
                <th scope="col">Driver</th>
                <Num>Deliveries</Num>
                <Num>Trips</Num>
                <Num>Stops a trip</Num>
                <Num>On the road</Num>
                <Num>Door to door</Num>
                <Num>On time</Num>
              </tr>
            </thead>
            <tbody>
              {r.drivers.length === 0 && (
                <EmptyRow columns={7} text="No deliveries went out on a driver's trip." />
              )}
              {r.drivers.map((d) => (
                <tr key={d.employeeId}>
                  <td>{d.name}</td>
                  <td className="num">{d.deliveries}</td>
                  <td className="num">{d.runs}</td>
                  <td className="num">{(d.stopsPerRunHundredths / 100).toFixed(2)}</td>
                  <td className="num">{mins(d.roadAverageSeconds)}</td>
                  <td className="num">{mins(d.doorAverageSeconds)}</td>
                  <td className="num">{onTime(d.onTimeBps)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          <Table
            id="reports-delivery-zones"
            title="Deliveries by zone"
            note="The delivery zone recorded with each order."
            actions={csv('zones', 'Deliveries by zone')}
          >
            <GroupHead first="Zone" extra="Fees" />
            <tbody>
              {r.zones.length === 0 && <EmptyRow columns={6} text="No zones to show." />}
              {r.zones.map((z) => (
                <GroupRow
                  key={z.zoneId ?? 'none'}
                  label={z.name}
                  extra={dollarsText(z.feeCents)}
                  g={z}
                />
              ))}
            </tbody>
          </Table>
          <Table
            id="reports-delivery-distance"
            title="Deliveries by distance"
            note={
              r.distances.shopKnown
                ? `Straight-line miles from the shop. ${
                    r.distances.noPosition === 0
                      ? 'Every delivery had a stored position.'
                      : `${String(r.distances.noPosition)} without a stored position ${r.distances.noPosition === 1 ? 'is' : 'are'} not counted here.`
                  }`
                : "The shop's own position is not set (Settings, Delivery route suggestions), so there are no distances."
            }
            actions={csv('distances', 'Deliveries by distance')}
          >
            <GroupHead first="Distance" />
            <tbody>
              {r.distances.rows.length === 0 && <EmptyRow columns={5} text="No distances." />}
              {r.distances.rows.map((d) => (
                <GroupRow key={d.band} label={BAND[d.band] ?? d.band} g={d} />
              ))}
            </tbody>
          </Table>
          <Table
            id="reports-delivery-hours"
            title="Deliveries by hour"
            note="By the hour each order was sent."
            actions={csv('hours', 'Deliveries by hour')}
          >
            <GroupHead first="Hour" />
            <tbody>
              {r.hours.length === 0 && <EmptyRow columns={5} text="No deliveries by hour." />}
              {r.hours.map((h) => (
                <GroupRow key={h.hour} label={hourText(h.hour)} g={h} />
              ))}
            </tbody>
          </Table>
        </>
      )}
    </>
  );
}

function Num({ children }: { children: ReactNode }) {
  return (
    <th scope="col" className="num">
      {children}
    </th>
  );
}

/** An empty table says so in one plain line, never a header alone. */
function EmptyRow({ columns, text }: { columns: number; text: string }) {
  return (
    <tr>
      <td colSpan={columns} className="table-empty">
        {text}
      </td>
    </tr>
  );
}

function GroupHead({ first, extra }: { first: string; extra?: string }) {
  return (
    <thead>
      <tr>
        <th scope="col">{first}</th>
        {extra !== undefined && <Num>{extra}</Num>}
        <Num>Deliveries</Num>
        <Num>Sales</Num>
        <Num>On time</Num>
        <Num>Door to door</Num>
      </tr>
    </thead>
  );
}

function GroupRow({
  label,
  extra,
  g,
}: {
  label: string;
  extra?: string;
  g: {
    deliveries: number;
    netCents: number;
    onTimeBps: number | null;
    doorAverageSeconds: number | null;
  };
}) {
  return (
    <tr>
      <td>{label}</td>
      {extra !== undefined && <td className="num">{extra}</td>}
      <td className="num">{g.deliveries}</td>
      <td className="num">{dollarsText(g.netCents)}</td>
      <td className="num">{onTime(g.onTimeBps)}</td>
      <td className="num">{mins(g.doorAverageSeconds)}</td>
    </tr>
  );
}

function Table({
  id,
  title,
  note,
  actions,
  children,
}: {
  id: string;
  title: string;
  note: string;
  actions: ReactNode;
  children: ReactNode;
}) {
  return (
    <Panel id={id} title={title} note={note} actions={actions}>
      <div className="table-scroll">
        <table className="grid-table reports-table">{children}</table>
      </div>
    </Panel>
  );
}
