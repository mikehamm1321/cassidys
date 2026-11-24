import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DailyClosePreview } from '@cassidys/contracts';
import { getDailyClose } from '../api/daily-close';
import { dollars } from '../model/money';
import { describeError } from '../state/useMenuEditor';
import { TenderCorrections } from './TenderCorrections';
import { CloseDayPanel } from './CloseDayPanel';
import { ApiError } from '../api/menu-admin';
import { TipsPanel } from './TipsPanel';
import { PrintHeading } from './reports/PrintHeading';
import { useShopTime } from '../api/reports';

export function DailyCloseTab({
  canCorrect = false,
  canClose = false,
}: {
  canCorrect?: boolean;
  canClose?: boolean;
}) {
  const [date, setDate] = useState<string>();
  const [locked, setLocked] = useState(false);
  const [denied, setDenied] = useState<string>();
  const mayInstall = useRef(true);
  const canInstall = () => mayInstall.current;
  useEffect(() => {
    mayInstall.current = true;
    return () => {
      mayInstall.current = false;
    };
  }, []);
  const client = useQueryClient();
  const shop = useShopTime();
  const report = useQuery({
    queryKey: ['daily-close', date ?? 'today'],
    queryFn: async () => {
      try {
        return await getDailyClose(date);
      } catch (error) {
        // Latch before React's deferred query notification: a concurrent successful
        // POST must never replace an already observed permission denial.
        if (error instanceof ApiError && [401, 403].includes(error.status)) {
          mayInstall.current = false;
          setDenied(error.message);
        }
        throw error;
      }
    },
    retry: false,
    enabled: denied === undefined,
  });
  const accessError =
    report.error instanceof ApiError && [401, 403].includes(report.error.status)
      ? report.error.message
      : undefined;
  if (accessError !== undefined || denied !== undefined) mayInstall.current = false;
  useEffect(() => {
    if (accessError !== undefined) {
      setDenied(accessError);
      client.removeQueries({ queryKey: ['daily-close'] });
    }
  }, [accessError, client]);
  if (denied !== undefined || accessError !== undefined)
    return <p role="alert">{denied ?? accessError}. Sign in again to check report access.</p>;
  return (
    <section className="reports daily-close" aria-labelledby="daily-close-title">
      {/* On paper only: the shop, "Daily close: <business day>", when it was printed. */}
      {report.data !== undefined && (
        <PrintHeading report="Daily close" period={report.data.report.businessDate} shop={shop} />
      )}
      <div className="reports-head">
        <h2 id="daily-close-title">
          {report.data?.close ? 'Daily close report' : 'Daily close preview'}
        </h2>
        <p className="muted">
          {report.data?.close
            ? 'This day is closed. The saved totals cannot change.'
            : 'Review the recorded sales and payments. This day is not locked; staff can still make changes.'}
        </p>
      </div>
      <div className="reports-range" role="group" aria-label="Business day">
        <label className="reports-date">
          Business date
          <input
            type="date"
            value={date ?? report.data?.report.businessDate ?? ''}
            disabled={locked}
            onChange={(e) => {
              setDate(e.target.value || undefined);
            }}
          />
        </label>
        <button
          type="button"
          className="btn"
          disabled={locked}
          onClick={() => {
            if (date === undefined) void report.refetch();
            else setDate(undefined);
          }}
        >
          Today at the shop
        </button>
        <button
          type="button"
          className="btn"
          disabled={report.isFetching || locked}
          onClick={() => {
            void report.refetch();
          }}
        >
          Refresh
        </button>
      </div>
      {report.isPending && <p className="loading">Loading the day's totals…</p>}
      {report.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load the daily close: {describeError(report.error)}. Try Refresh.
        </div>
      )}
      {report.data !== undefined && report.error === null && (
        <Preview report={report.data.report} />
      )}
      {report.data !== undefined && report.error === null && (
        <TipsPanel businessDate={report.data.report.businessDate} />
      )}
      <CloseDayPanel
        view={report.data}
        valid={report.error === null && !report.isFetching}
        canClose={canClose}
        onLock={setLocked}
        onDenied={(message) => {
          mayInstall.current = false;
          setDenied(message);
          client.removeQueries({ queryKey: ['daily-close'] });
        }}
        onRefresh={() => {
          void report.refetch();
        }}
        onClosed={async (closed) => {
          if (!canInstall()) return;
          await client.cancelQueries({ queryKey: ['daily-close', date ?? 'today'], exact: true });
          if (!canInstall()) return;
          const { report: savedReport, ...close } = closed;
          client.setQueryData(['daily-close', date ?? 'today'], {
            ...report.data,
            report: savedReport,
            close,
          });
        }}
      />
      {canCorrect && !locked && report.data !== undefined && report.error === null && (
        <TenderCorrections
          key={report.data.report.businessDate}
          businessDate={report.data.report.businessDate}
          onChanged={() => {
            void report.refetch();
          }}
        />
      )}
    </section>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="reports-figure">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}
function Preview({ report: r }: { report: DailyClosePreview }) {
  const { sales: s, tenders: t, register: cash } = r.totals;
  const localTime = (iso: string) =>
    new Date(iso).toLocaleString('en-US', {
      timeZone: r.timeZone,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  const rows = [
    { label: 'Cash', amounts: t.cash },
    { label: 'Credit', amounts: t.credit },
    { label: 'Online', amounts: t.online },
    // ADR-0019: credit customers spent; no money came in, so it is not in the shop payments.
    { label: 'Customer credit', amounts: t.customerCredit },
  ];
  return (
    <>
      <p className="muted">
        As of {localTime(r.asOf)} ({r.timeZone}). Business day starts at {r.cutoff}. Window:{' '}
        {localTime(r.periodStart)} to {localTime(r.periodEnd)}.
      </p>
      <section className="reports-section" aria-labelledby="close-payments">
        <h3 id="close-payments">Payments recorded</h3>
        <p>
          Compare Credit with the Echelon batch report. Payments belong to the day they were
          recorded, even when the order was taken on a different day.
        </p>
        <div className="table-scroll">
          <table className="grid-table reports-table" aria-label="Payments recorded">
            <thead>
              <tr>
                <th scope="col">Tender</th>
                <th scope="col" className="num">
                  Received
                </th>
                <th scope="col" className="num">
                  Returned
                </th>
                <th scope="col" className="num">
                  Net
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ label, amounts }) => (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  <td className="num">{dollars(amounts.receivedCents)}</td>
                  <td className="num">{dollars(amounts.refundedCents)}</td>
                  <td className="num">{dollars(amounts.netCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <dl className="reports-totals" aria-label="Payment totals">
          <Figure label="Net shop payments" value={dollars(t.shopNetCents)} />
          <Figure label="Money returned" value={dollars(t.shopRefundedCents)} />
          <Figure label="Counter cash collected (net)" value={dollars(t.counterCashCents)} />
          <Figure label="Driver cash collected (net)" value={dollars(t.driverCashCents)} />
        </dl>
        <p className="muted">
          Received reflects corrected payment records; Returned means money actually given back.
          Tips are included in payment amounts, not sales.
        </p>
        {(t.otherCard.receivedCents !== 0 ||
          t.otherCard.refundedCents !== 0 ||
          t.otherCard.netCents !== 0) && (
          <div className="banner banner-info" role="status">
            Other reader payments need reconciliation: received {dollars(t.otherCard.receivedCents)}
            , returned {dollars(t.otherCard.refundedCents)}, net {dollars(t.otherCard.netCents)}.
            Included in shop payments, separate from Credit and Online.
          </div>
        )}
        <p className="muted">
          Test card payments (excluded from shop payments): received{' '}
          {dollars(t.testCard.receivedCents)}, returned {dollars(t.testCard.refundedCents)}, net{' '}
          {dollars(t.testCard.netCents)}.
        </p>
      </section>
      <section className="reports-section" aria-labelledby="close-sales">
        <h3 id="close-sales">Sales on this business day</h3>
        <dl className="reports-totals">
          <Figure label="Orders" value={String(s.orders)} />
          <Figure label="Gross sales" value={dollars(s.grossCents)} />
          <Figure label="Discounts" value={dollars(s.discountCents)} />
          <Figure label="Net sales before tax and fees" value={dollars(s.netCents)} />
          <Figure label="Tax" value={dollars(s.taxCents)} />
          <Figure label="Fees" value={dollars(s.feeCents)} />
          <Figure label="Sales including tax and fees" value={dollars(s.totalCents)} />
          <Figure label="Average net ticket" value={dollars(s.averageCents)} />
          <Figure label="Voided orders" value={String(s.voidedOrders)} />
          <Figure label="Voided amount" value={dollars(s.voidedCents)} />
        </dl>
      </section>
      <section className="reports-section" aria-labelledby="close-register">
        <h3 id="close-register">Recorded register cash movement</h3>
        <p className="muted">
          Movement during this day, not a physical count or an opening float. Driver collections
          enter the register only when handed in.
        </p>
        <dl className="reports-totals">
          <Figure label="Net register movement" value={dollars(cash.movementCents)} />
          <Figure label="Driver banks issued" value={dollars(cash.bankIssuedCents)} />
          <Figure label="Driver cash handed in" value={dollars(cash.handedInCents)} />
          <Figure label="Card tips paid out" value={dollars(cash.cardTipsPaidCents)} />
          <Figure label="No sale requests" value={String(r.noSaleCount)} />
        </dl>
      </section>
      {r.totals.earlierOrderChanges.orders > 0 && (
        <section className="reports-section" aria-labelledby="close-earlier">
          <h3 id="close-earlier">Changes to earlier orders</h3>
          <p className="muted">
            Edits and cancellations recorded today for earlier business dates. These signed amounts
            are separate from today's sales; the earlier day's report stays unchanged.
          </p>
          <dl className="reports-totals">
            <Figure
              label="Earlier orders changed"
              value={String(r.totals.earlierOrderChanges.orders)}
            />
            <Figure
              label="Net sales adjustment"
              value={dollars(r.totals.earlierOrderChanges.netCents)}
            />
            <Figure label="Tax adjustment" value={dollars(r.totals.earlierOrderChanges.taxCents)} />
            <Figure label="Fee adjustment" value={dollars(r.totals.earlierOrderChanges.feeCents)} />
            <Figure
              label="Total adjustment"
              value={dollars(r.totals.earlierOrderChanges.totalCents)}
            />
            <Figure
              label="Earlier orders voided"
              value={String(r.totals.earlierOrderChanges.voidedOrders)}
            />
            <Figure
              label="Earlier orders voided amount"
              value={dollars(r.totals.earlierOrderChanges.voidedCents)}
            />
          </dl>
        </section>
      )}
    </>
  );
}
