import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { CorrectableReceipt, CorrectTenderRequest } from '@cassidys/contracts';
import {
  correctPayment,
  getCorrectablePayments,
  getPaymentHistory,
} from '../api/tender-corrections';
import { ApiError } from '../api/menu-admin';
import { dollars } from '../model/money';
import { formatShopDateTime } from '../model/shop-time';
import { useShopTime } from '../api/reports';
import { describeError } from '../state/useMenuEditor';
import { useUnsavedChanges, useUnsavedWork } from '../state/unsaved';

/** The correction being written, for the question when it is closed. */
const CORRECTION = { group: 'tender-correction' } as const;

const tenderName = (tender: string) => (tender === 'CASH' ? 'Cash' : 'Credit');
const orderName = (receipt: CorrectableReceipt) =>
  receipt.displayNumber === null ? receipt.orderId : `#${String(receipt.displayNumber)}`;

/** Manager reconciliation of completed counter receipts. Amounts and revisions come from the hub. */
export function TenderCorrections({
  businessDate,
  onChanged,
}: {
  businessDate: string;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [after, setAfter] = useState<string>();
  const [selected, setSelected] = useState<CorrectableReceipt>();
  const [success, setSuccess] = useState(false);
  const unsaved = useUnsavedChanges();
  const list = useQuery({
    queryKey: ['correctable-payments', businessDate, after],
    queryFn: () => getCorrectablePayments(businessDate, after),
    enabled: open,
    retry: false,
  });
  return (
    <section className="reports-section" aria-label="Payment record corrections">
      <h3>Correct a payment record</h3>
      <p>
        Compare completed counter payments with the cash and card slips. Select the date the payment
        was recorded to find an earlier receipt.
      </p>
      {!open && (
        <button
          className="btn"
          type="button"
          onClick={() => {
            setOpen(true);
          }}
        >
          Review recorded payments
        </button>
      )}
      {success && (
        <p className="banner banner-ok" role="status">
          Payment record corrected. The order is still paid and completed.
        </p>
      )}
      {open && selected === undefined && (
        <>
          {list.isPending && <p>Loading recorded payments…</p>}
          {list.error !== null && (
            <div className="banner banner-error" role="alert">
              {describeError(list.error)}.{' '}
              <button
                className="btn"
                type="button"
                onClick={() => {
                  void list.refetch();
                }}
              >
                Retry lookup
              </button>
            </div>
          )}
          {list.data !== undefined && list.error === null && (
            <>
              {list.data.payments.length === 0 ? (
                <p>No eligible completed counter payments on this date.</p>
              ) : (
                <div className="table-scroll">
                  <table
                    className="grid-table reports-table"
                    aria-label="Completed counter payments"
                  >
                    <thead>
                      <tr>
                        <th>Order</th>
                        <th>Amount</th>
                        <th>Original</th>
                        <th>Recorded as</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.data.payments.map((p) => (
                        <tr key={p.paymentId}>
                          <th scope="row">{orderName(p)}</th>
                          <td>{dollars(p.amountCents)}</td>
                          <td>{tenderName(p.originalTender)}</td>
                          <td>{tenderName(p.tender)}</td>
                          <td>
                            <button
                              className="btn"
                              type="button"
                              onClick={() => {
                                setSuccess(false);
                                setSelected(p);
                              }}
                            >
                              Correct order {orderName(p)}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="reports-range">
                {after !== undefined && (
                  <button
                    className="btn"
                    type="button"
                    onClick={() => {
                      setAfter(undefined);
                    }}
                  >
                    First payments
                  </button>
                )}
                {list.data.nextCursor !== null && (
                  <button
                    className="btn"
                    type="button"
                    onClick={() => {
                      setAfter(list.data.nextCursor ?? undefined);
                    }}
                  >
                    Next payments
                  </button>
                )}
                <button
                  className="btn"
                  type="button"
                  disabled={list.isFetching}
                  onClick={() => {
                    void list.refetch();
                  }}
                >
                  Refresh payments
                </button>
              </div>
            </>
          )}
        </>
      )}
      {selected !== undefined && (
        <CorrectionForm
          key={selected.paymentId}
          receipt={selected}
          onBack={() => {
            // Back closes the correction: a reason written in it asks first.
            unsaved.leave(CORRECTION, () => {
              setSelected(undefined);
              void list.refetch();
            });
          }}
          onDone={() => {
            setSelected(undefined);
            setSuccess(true);
            void list.refetch();
            onChanged();
          }}
        />
      )}
    </section>
  );
}

function CorrectionForm({
  receipt,
  onDone,
  onBack,
}: {
  receipt: CorrectableReceipt;
  onDone: () => void;
  onBack: () => void;
}) {
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState<{ command: CorrectTenderRequest; key: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [refused, setRefused] = useState(false);
  const shop = useShopTime();
  const running = useRef(false);
  // A reason written, or a correction whose answer never came (its retry key lives only
  // here): leaving loses it. A refused one has nothing left to retry.
  useUnsavedWork(
    reason.trim() !== '' && !refused
      ? `the payment correction for order ${orderName(receipt)}`
      : undefined,
    CORRECTION,
  );
  const history = useQuery({
    queryKey: ['payment-history', receipt.orderId],
    queryFn: () => getPaymentHistory(receipt.orderId),
    retry: false,
  });
  const payment = history.data?.payments.find((p) => p.paymentId === receipt.paymentId);
  const target = receipt.tender === 'CASH' ? 'CREDIT' : 'CASH';
  const stale = payment !== undefined && (payment.tender !== receipt.tender || payment.undone);
  // Reads may already reflect a committed command whose reply was lost. They must never
  // block replay of that exact command; the hub returns its durable saved response first.
  const cannotStart =
    stale || history.error !== null || payment === undefined || reason.trim() === '';
  async function send() {
    if (running.current || refused || (pending === undefined && cannotStart)) return;
    const attempt = pending ?? {
      key: crypto.randomUUID(),
      command: {
        paymentId: receipt.paymentId,
        orderId: receipt.orderId,
        expectedRevision: receipt.orderRevision,
        tender: target,
        reason: reason.trim(),
      },
    };
    running.current = true;
    setBusy(true);
    setPending(attempt);
    setError(undefined);
    try {
      await correctPayment(attempt.command, attempt.key);
      onDone();
    } catch (cause) {
      const knownRefusal =
        cause instanceof ApiError &&
        cause.status >= 400 &&
        cause.status < 500 &&
        !cause.retryable &&
        cause.code !== 'IDEMPOTENCY_IN_PROGRESS';
      setRefused(knownRefusal);
      setError(
        `${describeError(cause)}. ${knownRefusal ? 'Reload the payments before trying another correction.' : 'The result is uncertain. Retry this same correction to confirm it.'}`,
      );
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return (
    <form
      aria-label="Correct payment record"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <h4>
        Order {orderName(receipt)} · {dollars(receipt.amountCents)}
      </h4>
      <p>
        Originally {tenderName(receipt.originalTender)}; now recorded as{' '}
        {tenderName(receipt.tender)}.
      </p>
      <p>
        No money moves. This changes the whole payment record to {tenderName(target)}. The order
        stays paid and completed; the drawer stays shut.
      </p>
      {history.isPending && <p>Loading payment history…</p>}
      {history.error !== null && (
        <p role="alert">
          Could not load payment history: {describeError(history.error)}.{' '}
          {pending === undefined
            ? 'Go back and reload the payments.'
            : 'Retry this correction to confirm its result.'}
        </p>
      )}
      {payment !== undefined && payment.corrections.length > 0 && (
        <ol aria-label="Correction history">
          {payment.corrections.map((c) => (
            <li key={c.correctionId}>
              {tenderName(c.from)} → {tenderName(c.to)} · {dollars(c.amountCents)} · {c.reason} ·{' '}
              {c.correctedBy ?? 'Staff'} · {formatShopDateTime(c.correctedAt, shop.timeZone)}
            </li>
          ))}
        </ol>
      )}
      {stale && (
        <p role="alert">
          This payment changed.{' '}
          {pending === undefined
            ? 'Go back and reload the payments.'
            : 'Retry this correction to confirm its result.'}
        </p>
      )}
      <label className="field">
        Reason for correction
        <textarea
          className="input"
          maxLength={200}
          value={reason}
          disabled={pending !== undefined}
          onChange={(e) => {
            setReason(e.target.value);
          }}
        />
      </label>
      {error !== undefined && (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      )}
      <div className="reports-range">
        {!refused && (
          <button
            className="btn btn-primary"
            type="submit"
            disabled={busy || (pending === undefined && cannotStart)}
          >
            {busy
              ? 'Saving correction…'
              : pending === undefined
                ? `Record as ${tenderName(target)}`
                : 'Retry this correction'}
          </button>
        )}
        <button
          className="btn"
          type="button"
          disabled={busy || (pending !== undefined && !refused)}
          onClick={onBack}
        >
          Back to payments
        </button>
      </div>
    </form>
  );
}
