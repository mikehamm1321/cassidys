import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  EXCEPTIONS_REVIEW_NOTE,
  EXCEPTION_KIND_LABELS,
  overrideActionLabel,
  type ExceptionKind,
  type ExceptionRow,
  type ExceptionsReport,
} from '@cassidys/contracts';
import { getExceptionsReport } from '../../api/report-exceptions';
import { ApiError } from '../../api/menu-admin';
import { describeError } from '../../state/useMenuEditor';
import { formatShopDateTime, getShopTime } from '../../model/shop-time';
import { Panel, Stat, dollarsText } from './charts';
import { HubCsvButton } from './LaborDetailSection';
import { DrillValue } from './DrillDialog';

/** Kinds that carry an amount (No Sale and approvals have none). */
const HAS_AMOUNT = (kind: ExceptionKind) => kind !== 'NO_SALE' && kind !== 'MANAGER_OVERRIDE';

/** Hundredths per 100 orders as "7.50". */
const rateText = (hundredths: number) => (hundredths / 100).toFixed(2);

/**
 * RPT-R4: events the POS recorded that a manager may want to look at, with each person's
 * rate per 100 orders against the shop's median. Everything here is "to review", never a
 * finding about a person. Managers only (REPORTS_VIEW): left out for someone refused.
 */
export function ExceptionsSection({ from, to }: { from: string; to: string }) {
  const exceptions = useQuery({
    queryKey: ['exceptions-report', from, to],
    queryFn: () => getExceptionsReport(from, to),
    retry: false,
  });
  if (exceptions.isPending) return <p className="loading">Loading things to review…</p>;
  if (exceptions.error !== null) {
    if (exceptions.error instanceof ApiError && exceptions.error.status === 403) return null;
    return (
      <div className="banner banner-error" role="alert">
        Could not load things to review: {describeError(exceptions.error)}
      </div>
    );
  }
  return <ExceptionsBody r={exceptions.data} />;
}

function ExceptionsBody({ r }: { r: ExceptionsReport }) {
  const [kind, setKind] = useState<ExceptionKind | ''>('');
  const [person, setPerson] = useState('');
  const people = [...new Map(r.rows.map((x) => [x.employee.id, x.employee.name])).entries()];
  const shown = r.rows.filter(
    (x) => (kind === '' || x.kind === kind) && (person === '' || x.employee.id === person),
  );
  const params = { from: r.from, to: r.to };
  const median = (k: ExceptionKind) => r.medians.find((m) => m.kind === k);
  return (
    <Panel
      id="reports-exceptions"
      title="Things to review"
      define="exceptions"
      note={EXCEPTIONS_REVIEW_NOTE}
    >
      <dl className="reports-totals" aria-label="Things to review, by kind">
        {r.totals.map((t) => (
          <Stat
            key={t.kind}
            label={EXCEPTION_KIND_LABELS[t.kind]}
            value={String(t.count)}
            foot={HAS_AMOUNT(t.kind) && t.count > 0 ? dollarsText(t.amountCents) : undefined}
          />
        ))}
      </dl>

      <section className="reports-section" aria-labelledby="reports-exceptions-people">
        <div className="reports-section-head">
          <h3 id="reports-exceptions-people">To review, by person</h3>
          <HubCsvButton
            path="/v1/reports/exceptions/employees.csv"
            params={params}
            fileName={`exceptions-employees-${r.from}-to-${r.to}.csv`}
            title="Things to review by person"
          />
        </div>
        <p className="muted rc-note">
          Count of events, with the rate per 100 orders the person took. “Above usual” means at
          least 3 events and at least twice the shop’s median. Only people with {r.medianMinOrders}{' '}
          or more orders count toward the median.
        </p>
        {r.employees.length === 0 ? (
          <p className="muted">No orders or events on these dates.</p>
        ) : (
          <div className="table-scroll">
            <table className="grid-table reports-table" aria-label="Things to review by person">
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col" className="num">
                    Orders
                  </th>
                  {r.totals.map((t) => (
                    <th key={t.kind} scope="col" className="num">
                      {EXCEPTION_KIND_LABELS[t.kind]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {r.employees.map((e) => (
                  <tr key={`${e.kind}-${e.id}`}>
                    <td>
                      {e.kind === 'EMPLOYEE' ? e.name : <span className="muted">{e.name}</span>}
                    </td>
                    <td className="num">{e.orders}</td>
                    {e.kinds.map((k) => (
                      <td key={k.kind} className="num">
                        {k.count === 0 ? (
                          '—'
                        ) : (
                          <>
                            {k.count}
                            {k.ratePer100Hundredths !== null && (
                              <span className="muted"> · {rateText(k.ratePer100Hundredths)}</span>
                            )}
                            {k.aboveUsual && (
                              <span className="lh-above">
                                {' '}
                                ▲ <span>Above usual</span>
                              </span>
                            )}
                          </>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" colSpan={2}>
                    Shop median per 100 orders
                  </th>
                  {r.totals.map((t) => {
                    const m = median(t.kind);
                    return (
                      <td
                        key={t.kind}
                        className="num"
                        title={
                          m === undefined
                            ? undefined
                            : `${String(m.employeesCompared)} people compared`
                        }
                      >
                        {m?.medianPer100Hundredths == null
                          ? '—'
                          : rateText(m.medianPer100Hundredths)}
                      </td>
                    );
                  })}
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>

      <section className="reports-section" aria-labelledby="reports-exceptions-list">
        <div className="reports-section-head">
          <h3 id="reports-exceptions-list">Events to review</h3>
          <HubCsvButton
            path="/v1/reports/exceptions/rows.csv"
            params={params}
            fileName={`exceptions-rows-${r.from}-to-${r.to}.csv`}
            title="Events to review"
          />
        </div>
        {r.truncated && (
          <p className="banner banner-info" role="status">
            Showing {r.rows.length} of {r.totalRows} events. The tiles and the table by person count
            all of them.
          </p>
        )}
        <div className="lh-filters">
          <label>
            Kind{' '}
            <select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as ExceptionKind | '');
              }}
            >
              <option value="">All kinds</option>
              {r.totals.map((t) => (
                <option key={t.kind} value={t.kind}>
                  {EXCEPTION_KIND_LABELS[t.kind]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Person{' '}
            <select
              value={person}
              onChange={(e) => {
                setPerson(e.target.value);
              }}
            >
              <option value="">Everyone</option>
              {people.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {r.rows.length === 0 ? (
          <p className="muted">Nothing to review on these dates.</p>
        ) : shown.length === 0 ? (
          <p className="muted">No events match these filters.</p>
        ) : (
          <div className="table-scroll">
            <table className="grid-table reports-table" aria-label="Events to review">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Kind</th>
                  <th scope="col" className="num">
                    Order
                  </th>
                  <th scope="col">Who</th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                  <th scope="col">Reason</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((x, i) => (
                  <EventRow key={`${x.kind}-${x.at}-${String(i)}`} x={x} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </Panel>
  );
}

function EventRow({ x }: { x: ExceptionRow }) {
  const detail =
    x.kind === 'MANAGER_OVERRIDE' && x.action !== null ? overrideActionLabel(x.action) : x.detail;
  return (
    <tr>
      <td>{formatShopDateTime(x.at, getShopTime().timeZone)}</td>
      <td>
        {EXCEPTION_KIND_LABELS[x.kind]}
        {detail !== null && <span className="muted"> · {detail}</span>}
      </td>
      <td className="num">
        {/* RPT-R56: the order as the drill-down lists it (when it counts in these dates). */}
        <DrillValue
          title={x.orderNumber === null ? 'The order' : `Order #${String(x.orderNumber)}`}
          filters={x.orderId === null ? {} : { order: x.orderId }}
          empty={x.orderId === null || x.orderNumber === null}
        >
          {x.orderNumber === null ? '—' : `#${String(x.orderNumber)}`}
        </DrillValue>
      </td>
      <td>
        {x.employee.kind === 'EMPLOYEE' ? (
          x.employee.name
        ) : (
          <span className="muted">{x.employee.name}</span>
        )}
      </td>
      <td className="num">{x.amountCents === null ? '—' : dollarsText(x.amountCents)}</td>
      <td>
        {x.reason ?? '—'}
        {x.approvedBy !== null && <span className="muted"> · approved by {x.approvedBy}</span>}
      </td>
    </tr>
  );
}
