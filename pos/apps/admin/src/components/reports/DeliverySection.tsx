import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DRILL_ZONE_NONE, type DeliveryReport, type ReportDrillFilters } from '@cassidys/contracts';
import { getDeliveryReport } from '../../api/report-delivery';
import { ApiError } from '../../api/menu-admin';
import { describeError } from '../../state/useMenuEditor';
import { CsvButton } from './CsvButton';
import { Panel, RankBars, Stat, dollarsText, minutesText, percentText } from './charts';
import type { DefinitionKey } from './definitions';
import { useSort } from './sort';
import { DrillValue } from './DrillDialog';

const BAND: Record<string, string> = {
  UNDER_1: 'Under 1 mile',
  FROM_1_TO_2: '1 to under 2 miles',
  FROM_2_TO_3: '2 to under 3 miles',
  OVER_3: '3 miles or more',
};

/** Seconds as the kit's minutes text ("12 min"); a missing figure as a dash. */
const mins = (seconds: number | null) => minutesText(seconds === null ? null : seconds / 60);
const onTime = (bps: number | null) => (bps === null ? '—' : percentText(bps));

/** The plain average of the figures that exist (a driver with none is left out); null when none. */
function meanOf(values: readonly (number | null)[]): number | null {
  const some = values.filter((v) => v !== null);
  return some.length === 0 ? null : some.reduce((t, v) => t + v, 0) / some.length;
}
/** A mean count to one decimal: "2", "2.5". */
const oneDecimal = (n: number) => String(Math.round(n * 10) / 10);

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
        define="deliveries"
        note="Delivery sales are after discounts, before tax and fees. On time means delivered by the time the customer was promised."
      >
        {t.deliveries === 0 ? (
          <p className="reports-empty">No deliveries on these dates.</p>
        ) : (
          <>
            <dl className="reports-totals" aria-label="Deliveries">
              <Stat label="Deliveries" define="deliveries" value={String(t.deliveries)} />
              <Stat
                label="Delivery sales"
                define="deliverySales"
                value={dollarsText(t.netCents)}
                foot={`${percentText(t.shareBps)} of all sales`}
              />
              <Stat label="Delivery fees" define="deliveryFees" value={dollarsText(t.feeCents)} />
              <Stat
                label="Average delivery ticket"
                define="averageTicket"
                value={dollarsText(t.averageCents)}
              />
              <Stat
                label="On time"
                define="onTime"
                value={onTime(p.onTimeBps)}
                foot={`${String(p.onTime)} of ${String(p.measured)} with a promised time`}
              />
              <Stat
                label="Average lateness"
                define="averageLateness"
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
            title="Delivered after the promised time"
            define="lateList"
            note="Delivered after the promised time, the most minutes late first, 100 at most (here and in the CSV). Order numbers only."
            actions={csv('late', 'Delivered after the promised time')}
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
                        {/* RPT-R56: the order itself, as the drill-down lists it. */}
                        <DrillValue
                          title={
                            l.displayNumber === null
                              ? 'Late delivery'
                              : `Order #${String(l.displayNumber)}`
                          }
                          filters={{ order: l.orderId }}
                        >
                          {l.displayNumber === null ? '—' : `#${String(l.displayNumber)}`}
                        </DrillValue>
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
          <Drivers r={r} actions={csv('drivers', 'Deliveries by driver')} />
          <Zones r={r} actions={csv('zones', 'Deliveries by zone')} />
          <Distances r={r} actions={csv('distances', 'Deliveries by distance')} />
          <Table
            id="reports-delivery-hours"
            title="Deliveries by hour"
            define="deliveriesByHour"
            note="By the hour each order was sent."
            actions={csv('hours', 'Deliveries by hour')}
          >
            <GroupHead first="Hour" />
            <tbody>
              {r.hours.length === 0 && <EmptyRow columns={5} text="No deliveries by hour." />}
              {r.hours.map((h) => (
                <GroupRow
                  key={h.hour}
                  label={hourText(h.hour)}
                  g={h}
                  drill={{
                    title: `Deliveries sent at ${hourText(h.hour)}`,
                    filters: { type: 'DELIVERY', hour: h.hour },
                  }}
                />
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

function GroupHead({
  first,
  extra,
  head,
}: {
  first: string;
  extra?: string;
  /** A sortable number head (useSort); without one the heads are plain. */
  head?: (key: string, label: string) => ReactNode;
}) {
  const col = (key: string, label: string) =>
    head === undefined ? <Num>{label}</Num> : head(key, label);
  return (
    <thead>
      <tr>
        <th scope="col">{first}</th>
        {extra !== undefined && col('extra', extra)}
        {col('deliveries', 'Deliveries')}
        {col('sales', 'Sales')}
        {col('onTime', 'On time')}
        {col('door', 'Door to door')}
      </tr>
    </thead>
  );
}

function GroupRow({
  label,
  extra,
  g,
  drill,
}: {
  label: string;
  extra?: string;
  g: {
    deliveries: number;
    netCents: number;
    onTimeBps: number | null;
    doorAverageSeconds: number | null;
  };
  /** RPT-R56: the deliveries and sales open the orders behind them. */
  drill?: { title: string; filters: ReportDrillFilters };
}) {
  const value = (text: ReactNode) =>
    drill === undefined ? (
      text
    ) : (
      <DrillValue title={drill.title} filters={drill.filters} empty={g.deliveries === 0}>
        {text}
      </DrillValue>
    );
  return (
    <tr>
      <td>{label}</td>
      {extra !== undefined && <td className="num">{extra}</td>}
      <td className="num">{value(g.deliveries)}</td>
      <td className="num">{value(dollarsText(g.netCents))}</td>
      <td className="num">{onTime(g.onTimeBps)}</td>
      <td className="num">{mins(g.doorAverageSeconds)}</td>
    </tr>
  );
}

function Table({
  id,
  title,
  note,
  define,
  actions,
  chart,
  children,
}: {
  id: string;
  title: string;
  note: string;
  define?: DefinitionKey;
  actions: ReactNode;
  /** Bars drawn above the table (zones, distance). */
  chart?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Panel id={id} title={title} note={note} define={define} actions={actions}>
      {chart}
      <div className="table-scroll">
        <table className="grid-table reports-table">{children}</table>
      </div>
    </Panel>
  );
}

interface GroupFigures {
  deliveries: number;
  netCents: number;
  onTimeBps: number | null;
  doorAverageSeconds: number | null;
}
const groupColumns = {
  deliveries: (g: GroupFigures) => g.deliveries,
  sales: (g: GroupFigures) => g.netCents,
  onTime: (g: GroupFigures) => g.onTimeBps,
  door: (g: GroupFigures) => g.doorAverageSeconds,
};

function Drivers({ r, actions }: { r: DeliveryReport; actions: ReactNode }) {
  const { sorted, head } = useSort(r.drivers, {
    deliveries: (d) => d.deliveries,
    trips: (d) => d.runs,
    stops: (d) => d.stopsPerRunHundredths,
    road: (d) => d.roadAverageSeconds,
    door: (d) => d.doorAverageSeconds,
    onTime: (d) => d.onTimeBps,
  });
  const n = r.drivers.length;
  const totalDeliveries = r.drivers.reduce((t, d) => t + d.deliveries, 0);
  const totalTrips = r.drivers.reduce((t, d) => t + d.runs, 0);
  const road = meanOf(r.drivers.map((d) => d.roadAverageSeconds));
  const door = meanOf(r.drivers.map((d) => d.doorAverageSeconds));
  const stops = meanOf(r.drivers.map((d) => d.stopsPerRunHundredths));
  const late = meanOf(r.drivers.map((d) => d.onTimeBps));
  return (
    <Table
      id="reports-delivery-drivers"
      title="Deliveries by driver"
      define="byDriver"
      note="Trips are the runs a driver went out on. On the road is from leaving the shop to delivered; door to door is from sent to the kitchen to delivered. The average row is the plain average of the drivers above. No tips: the hub cannot tie a card tip to a driver."
      actions={actions}
    >
      <thead>
        <tr>
          <th scope="col">Driver</th>
          {head('deliveries', 'Deliveries')}
          {head('trips', 'Trips')}
          {head('stops', 'Stops a trip')}
          {head('road', 'On the road (average)')}
          {head('door', 'Door to door (average)')}
          {head('onTime', 'On time')}
        </tr>
      </thead>
      <tbody>
        {n === 0 && <EmptyRow columns={7} text="No deliveries went out on a driver's trip." />}
        {sorted.map((d) => (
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
            <td className="num">{d.runs}</td>
            <td className="num">{(d.stopsPerRunHundredths / 100).toFixed(2)}</td>
            <td className="num">{mins(d.roadAverageSeconds)}</td>
            <td className="num">{mins(d.doorAverageSeconds)}</td>
            <td className="num">{onTime(d.onTimeBps)}</td>
          </tr>
        ))}
      </tbody>
      {n > 0 && (
        <tfoot>
          <tr>
            <th scope="row">Total</th>
            <td className="num">{totalDeliveries}</td>
            <td className="num">{totalTrips}</td>
            <td className="num">—</td>
            <td className="num">—</td>
            <td className="num">—</td>
            <td className="num">—</td>
          </tr>
          <tr>
            <th scope="row">Average per driver</th>
            <td className="num">{oneDecimal(totalDeliveries / n)}</td>
            <td className="num">{oneDecimal(totalTrips / n)}</td>
            <td className="num">{stops === null ? '—' : (stops / 100).toFixed(2)}</td>
            <td className="num">{mins(road === null ? null : Math.round(road))}</td>
            <td className="num">{mins(door === null ? null : Math.round(door))}</td>
            <td className="num">{onTime(late === null ? null : Math.round(late))}</td>
          </tr>
        </tfoot>
      )}
    </Table>
  );
}

function Zones({ r, actions }: { r: DeliveryReport; actions: ReactNode }) {
  const { sorted, head } = useSort(r.zones, { ...groupColumns, extra: (z) => z.feeCents });
  return (
    <Table
      id="reports-delivery-zones"
      title="Deliveries by zone"
      define="byZone"
      note="The delivery zone recorded with each order."
      actions={actions}
      chart={
        r.zones.length === 0 ? undefined : (
          <RankBars
            label="Deliveries by zone"
            rows={r.zones.map((z) => ({
              key: z.zoneId ?? 'none',
              label: z.name,
              value: z.deliveries,
              text: String(z.deliveries),
              detail: dollarsText(z.netCents),
            }))}
          />
        )
      }
    >
      <GroupHead first="Zone" extra="Fees" head={head} />
      <tbody>
        {r.zones.length === 0 && <EmptyRow columns={6} text="No zones to show." />}
        {sorted.map((z) => (
          <GroupRow
            key={z.zoneId ?? 'none'}
            label={z.name}
            extra={dollarsText(z.feeCents)}
            g={z}
            drill={{
              title:
                z.zoneId === null ? 'Deliveries with no zone recorded' : `Deliveries in ${z.name}`,
              filters: { zone: z.zoneId ?? DRILL_ZONE_NONE },
            }}
          />
        ))}
      </tbody>
      {r.zones.length > 0 && (
        <tfoot>
          <tr>
            <th scope="row">Total</th>
            <td className="num">{dollarsText(r.totals.feeCents)}</td>
            <td className="num">{r.totals.deliveries}</td>
            <td className="num">{dollarsText(r.totals.netCents)}</td>
            <td className="num">{onTime(r.promise.onTimeBps)}</td>
            <td className="num">—</td>
          </tr>
        </tfoot>
      )}
    </Table>
  );
}

function Distances({ r, actions }: { r: DeliveryReport; actions: ReactNode }) {
  const rows = r.distances.rows;
  return (
    <Table
      id="reports-delivery-distance"
      title="Deliveries by distance"
      define="byDistance"
      note={
        r.distances.shopKnown
          ? `Straight-line miles from the shop. ${
              r.distances.noPosition === 0
                ? 'Every delivery had a stored position.'
                : `${String(r.distances.noPosition)} without a stored position ${r.distances.noPosition === 1 ? 'is' : 'are'} not counted here.`
            }`
          : "The shop's own position is not set (Settings, Delivery route suggestions), so there are no distances."
      }
      actions={actions}
      chart={
        rows.length === 0 ? undefined : (
          <RankBars
            label="Deliveries by distance"
            rows={rows.map((d) => ({
              key: d.band,
              label: BAND[d.band] ?? d.band,
              value: d.deliveries,
              text: String(d.deliveries),
              detail: dollarsText(d.netCents),
            }))}
          />
        )
      }
    >
      <GroupHead first="Distance" />
      <tbody>
        {rows.length === 0 && <EmptyRow columns={5} text="No distances." />}
        {rows.map((d) => (
          <GroupRow key={d.band} label={BAND[d.band] ?? d.band} g={d} />
        ))}
      </tbody>
    </Table>
  );
}
