import { useQuery } from '@tanstack/react-query';
import {
  DRILL_EMPLOYEE_UNRECORDED,
  type OperationsEmployeeRow,
  type OperationsReport,
  type OperationsTender,
  type ReportDrillFilters,
} from '@cassidys/contracts';
import { getOperationsReport } from '../../api/report-operations';
import { describeError } from '../../state/useMenuEditor';
import { Panel, RankBars, Stat, dollarsText, percentText } from './charts';
import { CsvButton } from './CsvButton';
import { Compared } from './Compared';
import { useSort } from './sort';
import { DrillValue } from './DrillDialog';

/** RPT-R56: the orders a row took, as the drill-down finds them (a person, a channel, nobody). */
function takenFilters(e: OperationsEmployeeRow): ReportDrillFilters {
  if (e.kind === 'EMPLOYEE') return { employee: e.id };
  if (e.kind === 'CHANNEL') return { channel: e.id as ReportDrillFilters['channel'] };
  return { employee: DRILL_EMPLOYEE_UNRECORDED };
}

const TENDER_NAMES: Record<OperationsTender, string> = {
  CASH: 'Cash',
  CREDIT: 'Credit',
  ONLINE: 'Online',
  CUSTOMER_CREDIT: 'Customer credit',
  CARD_READER: 'Card reader',
};

/** Wave 10: who sold what, and where money went back out, by employee. Managers only. */
export function OperationsSection({ from, to }: { from: string; to: string }) {
  const ops = useQuery({
    queryKey: ['operations-report', from, to],
    queryFn: () => getOperationsReport(from, to),
    retry: false,
  });
  if (ops.isPending) return <p className="loading">Loading sales by employee…</p>;
  if (ops.error !== null)
    return (
      <div className="banner banner-error" role="alert">
        Could not load sales by employee: {describeError(ops.error)}
      </div>
    );
  return isEmpty(ops.data) ? (
    <p className="reports-empty">Nothing to show here for these dates.</p>
  ) : (
    <OperationsBody r={ops.data} />
  );
}

/** Nothing to show: no order sent and no payment, undo or refund recorded on these dates. */
function isEmpty(r: OperationsReport): boolean {
  return (
    r.cancellations.sentOrders === 0 &&
    r.tenders.rows.every((t) => t.count === 0 && t.cents === 0) &&
    r.undone.count === 0 &&
    r.refunds.count === 0
  );
}

const count = (n: number) => (n === 0 ? '—' : String(n));
const money = (n: number, cents: number) => (n === 0 ? '—' : dollarsText(cents));

function OperationsBody({ r }: { r: OperationsReport }) {
  const t = r.employeeTotals;
  const { sorted, head } = useSort(r.employees, {
    orders: (e) => e.orders,
    net: (e) => e.netCents,
    afterRefunds: (e) => e.netAfterRefundsCents ?? null,
    average: (e) => (e.orders === 0 ? null : e.averageCents),
    discounts: (e) => e.discountCents,
    cancelled: (e) => e.cancelledCents,
    undone: (e) => e.undoneCents,
    refunds: (e) => e.refundCents,
    noSale: (e) => e.noSaleCount,
  });
  // Wave R1 (Q-128): net after refunds, when the hub sends it.
  const afterRefunds = t.netAfterRefundsCents !== undefined;
  return (
    <>
      <dl className="reports-totals" aria-label="Money that went back out">
        <Stat
          label="Cancelled orders"
          define="cancelledOrders"
          value={String(r.cancellations.count)}
          foot={`${percentText(r.cancellations.shareBps)} of sent orders`}
        />
        <Stat
          label="Refunds"
          define="refunds"
          value={dollarsText(r.refunds.cents)}
          foot={`${String(r.refunds.count)} recorded`}
        />
        <Stat
          label="Payments undone"
          define="paymentsUndone"
          value={String(r.undone.count)}
          foot={dollarsText(r.undone.cents)}
        />
        <Stat
          label="Discounts"
          define="discounts"
          value={dollarsText(r.discounts.totalCents)}
          foot={`${percentText(r.discounts.shareBps)} of gross`}
        />
      </dl>
      <Compared
        comparison={r.comparison}
        items={[
          { key: 'orders', label: 'Orders' },
          { key: 'netCents', label: 'Net sales' },
          { key: 'cancelled', label: 'Cancelled', goodWhenUp: false },
          { key: 'refundCents', label: 'Refunds', goodWhenUp: false },
          { key: 'undone', label: 'Payments undone', goodWhenUp: false },
          { key: 'discountCents', label: 'Discounts', goodWhenUp: false },
          { key: 'noSale', label: 'No Sale', goodWhenUp: false },
        ]}
      />

      <Panel
        id="reports-ops-employees"
        title="Sales by employee"
        define="byEmployee"
        actions={
          <CsvButton
            report="operations"
            file="employees"
            title="Sales by employee"
            from={r.from}
            to={r.to}
          />
        }
        note={`Orders each person sent, and the cancellations, undone payments, refunds and No sale presses they made. Website and phone assistant orders have their own row.${
          afterRefunds
            ? ' Net after refunds is the net of the orders they took less the refunds they gave.'
            : ''
        }`}
      >
        <div className="table-scroll">
          <table className="grid-table reports-table">
            <thead>
              <tr>
                <th scope="col">Employee</th>
                {head('orders', 'Orders')}
                {head('net', 'Net sales')}
                {afterRefunds && head('afterRefunds', 'Net after refunds')}
                {head('average', 'Average ticket')}
                {head('discounts', 'Discounts')}
                {head('cancelled', 'Cancelled')}
                {head('undone', 'Undone payments')}
                {head('refunds', 'Refunds')}
                {head('noSale', 'No Sale')}
              </tr>
            </thead>
            <tbody>
              {sorted.map((e) => (
                <tr key={`${e.kind}-${e.id}`}>
                  <td>
                    {e.kind === 'EMPLOYEE' ? e.name : <span className="muted">{e.name}</span>}
                  </td>
                  <td className="num">
                    <DrillValue
                      title={`Orders taken by ${e.name}`}
                      filters={takenFilters(e)}
                      empty={e.orders === 0}
                    >
                      {e.orders}
                    </DrillValue>
                  </td>
                  <td className="num">
                    <DrillValue
                      title={`Orders taken by ${e.name}`}
                      filters={takenFilters(e)}
                      empty={e.orders === 0}
                    >
                      {dollarsText(e.netCents)}
                    </DrillValue>
                  </td>
                  {afterRefunds && (
                    <td className="num">
                      {e.netAfterRefundsCents === undefined
                        ? '—'
                        : dollarsText(e.netAfterRefundsCents)}
                    </td>
                  )}
                  <td className="num">{e.orders === 0 ? '—' : dollarsText(e.averageCents)}</td>
                  <td className="num">{money(e.discountCount, e.discountCents)}</td>
                  <td className="num">{money(e.cancelledCount, e.cancelledCents)}</td>
                  <td className="num">{money(e.undoneCount, e.undoneCents)}</td>
                  <td className="num">{money(e.refundCount, e.refundCents)}</td>
                  <td className="num">{count(e.noSaleCount)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                <td className="num">{t.orders}</td>
                <td className="num">{dollarsText(t.netCents)}</td>
                {afterRefunds && (
                  <td className="num">{dollarsText(t.netAfterRefundsCents ?? t.netCents)}</td>
                )}
                <td className="num">{t.orders === 0 ? '—' : dollarsText(t.averageCents)}</td>
                <td className="num">{money(t.discountCount, t.discountCents)}</td>
                <td className="num">{money(t.cancelledCount, t.cancelledCents)}</td>
                <td className="num">{money(t.undoneCount, t.undoneCents)}</td>
                <td className="num">{money(t.refundCount, t.refundCents)}</td>
                <td className="num">{count(t.noSaleCount)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </Panel>

      <div className="rc-pair">
        <Panel
          id="reports-ops-cancel"
          title="Why orders were cancelled"
          define="whyCancelled"
          note="Orders cancelled after they were sent, by the reason chosen. A typed reason counts as Other."
        >
          {r.cancellations.count === 0 ? (
            <p className="muted">No orders cancelled.</p>
          ) : (
            <RankBars
              label="Cancelled orders by reason"
              rows={r.cancellations.byReason.map((c) => ({
                key: c.label,
                label: c.label,
                value: c.count,
                text: String(c.count),
                detail: dollarsText(c.cents),
              }))}
            />
          )}
        </Panel>
        <Panel
          id="reports-ops-tenders"
          title="How customers paid"
          define="howPaid"
          actions={
            <CsvButton
              report="operations"
              file="tenders"
              title="How customers paid"
              from={r.from}
              to={r.to}
            />
          }
          note="Payments recorded on these days, after undone payments and refunds. Tips are not included."
        >
          <RankBars
            label="Payments by tender"
            rows={r.tenders.rows.map((p) => ({
              key: p.tender,
              label: TENDER_NAMES[p.tender],
              value: Math.max(0, p.cents),
              text: dollarsText(p.cents),
              detail: percentText(p.shareBps),
            }))}
          />
          {r.tenders.tipCents !== 0 && (
            <p className="muted">Tips: {dollarsText(r.tenders.tipCents)}</p>
          )}
        </Panel>
      </div>
    </>
  );
}
