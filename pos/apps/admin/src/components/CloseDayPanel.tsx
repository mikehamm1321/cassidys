import { useRef, useState, type ReactNode } from 'react';
import type {
  BusinessDayClose,
  BusinessDayReview,
  CloseBusinessDayRequest,
  HeldMoneyKept,
  Till,
  TillView,
} from '@cassidys/contracts';
import { closeBusinessDay, keepHeldMoney } from '../api/daily-close';
import { ApiError } from '../api/menu-admin';
import { describeError } from '../state/useMenuEditor';
import { dollars } from '../model/money';
import { formatBusinessDate } from '../model/shop-time';
import { useUnsavedWork } from '../state/unsaved';
import { TillBox } from './TillBox';

/** Keep uncertain intent independent of a refreshed report; retry the exact accepted command. */
export function CloseDayPanel({
  view,
  valid,
  canClose,
  onLock,
  onClosed,
  onRefresh,
  onDenied,
}: {
  view: BusinessDayReview | undefined;
  valid: boolean;
  canClose: boolean;
  onLock: (locked: boolean) => void;
  onClosed: (result: BusinessDayClose) => Promise<void>;
  onDenied: (message: string) => void;
  onRefresh: () => void;
}) {
  const [reviewed, setReviewed] = useState<BusinessDayReview>();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState<{ key: string; command: CloseBusinessDayRequest }>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string>(),
    [refused, setRefused] = useState(false);
  const running = useRef(false);
  const [keeping, setKeeping] = useState<Keeping>();
  // RPT-S4: the till this screen saved last (shown until the review has it or a later one),
  // why the day was reloaded after a refused till save, and whether a typed till is unsaved.
  const [savedTill, setSavedTill] = useState<Till>();
  const [tillNotice, setTillNotice] = useState<{ date: string; text: string }>();
  const [tillDirty, setTillDirty] = useState(false);
  // There is nothing to type here (no counted amounts: Q-40), but a ticked confirmation and,
  // above all, a close whose answer never came (its retry key lives only here) are lost by
  // leaving, so they join the shared question.
  useUnsavedWork(
    reviewed !== undefined && (confirmed || pending !== undefined)
      ? `the daily close for ${formatBusinessDate(reviewed.report.businessDate)}`
      : keeping !== undefined && keeping.reason.trim() !== ''
        ? `the reason the shop kept ${dollars(keeping.heldCents)}`
        : undefined,
  );
  const keptTotal = (list: readonly { heldCents: number }[]) =>
    list.reduce((sum, k) => sum + k.heldCents, 0);
  const reviewedKept = (reviewed?.readiness.cancelledWithPayments ?? []).filter(
    (h) => h.kept !== undefined && h.dayClosed !== true,
  );
  function reset() {
    setReviewed(undefined);
    setPending(undefined);
    setConfirmed(false);
    setError(undefined);
    setRefused(false);
    onLock(false);
  }
  async function send() {
    if (running.current || !canClose || refused || (!pending && (!reviewed || !confirmed))) return;
    const attempt =
      pending ??
      (reviewed
        ? {
            key: crypto.randomUUID(),
            command: {
              businessDate: reviewed.report.businessDate,
              reviewToken: reviewed.reviewToken,
            },
          }
        : undefined);
    if (!attempt) return;
    running.current = true;
    setBusy(true);
    setPending(attempt);
    setError(undefined);
    try {
      const result = await closeBusinessDay(attempt.command, attempt.key);
      await onClosed(result);
      reset();
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        onDenied(cause.message);
        return;
      }
      const known =
        cause instanceof ApiError &&
        cause.status >= 400 &&
        cause.status < 500 &&
        !cause.retryable &&
        cause.code !== 'IDEMPOTENCY_IN_PROGRESS';
      setRefused(known);
      setError(
        `${describeError(cause)}. ${known ? 'Review the day again before another close.' : 'The result is uncertain. Retry this same close to confirm it.'}`,
      );
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  // The till sits first in every state (open, confirming, closed), so typing in it survives
  // opening the close confirmation. An older hub sends no till: no box.
  const source = view !== undefined && valid ? view : reviewed;
  const till = source === undefined ? undefined : tillOf(source, savedTill);
  const tillBox =
    source !== undefined && till !== undefined ? (
      <TillBox
        key={source.report.businessDate}
        till={till}
        businessDate={source.report.businessDate}
        timeZone={source.report.timeZone}
        editable={canClose}
        closed={source.close !== null}
        notice={tillNotice?.date === source.report.businessDate ? tillNotice.text : undefined}
        onSaved={(saved) => {
          setSavedTill(saved);
          setTillNotice(undefined);
        }}
        onReload={(text) => {
          setTillNotice({ date: source.report.businessDate, text });
          onRefresh();
        }}
        onDenied={onDenied}
        onDirty={setTillDirty}
      />
    ) : null;
  const body = panel();
  if (body === null) return null;
  return (
    <>
      {tillBox}
      {body}
    </>
  );
  function panel(): ReactNode {
    if (reviewed)
      return (
        <section className="reports-section" aria-label="Confirm daily close">
          <h3>Close {reviewed.report.businessDate}</h3>
          <p>
            Recorded payments: {dollars(reviewed.report.totals.tenders.shopNetCents)}. Check Cash,
            Credit and Online above.
          </p>
          {reviewedKept.length > 0 && (
            <p>
              Payments include {dollars(keptTotal(reviewedKept))} the shop kept on cancelled orders.
              The saved close lists them.
            </p>
          )}
          <p>
            Closing saves these totals permanently. If this is the current day, new orders, payments
            and No sale are blocked until the next business day. This does not settle the card
            terminal or count the register.
          </p>
          {tillDirty && (
            <p role="status" className="banner banner-info">
              The till above has amounts that are not saved. Save the till first, or they are lost
              when the day closes.
            </p>
          )}
          <label className="field">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={pending !== undefined}
              onChange={(e) => {
                setConfirmed(e.target.checked);
              }}
            />{' '}
            I reviewed the totals and unfinished work.
          </label>
          {error && (
            <p role="alert" className="banner banner-error">
              {error}
            </p>
          )}
          <div className="reports-range">
            {!refused && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || !canClose || (!pending && !confirmed)}
                onClick={() => {
                  void send();
                }}
              >
                {busy ? 'Closing…' : pending ? 'Retry this close' : 'Confirm and close day'}
              </button>
            )}
            {pending === undefined && (
              <button type="button" className="btn" onClick={reset}>
                Cancel close
              </button>
            )}
            {refused && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  reset();
                  onRefresh();
                }}
              >
                Review again
              </button>
            )}
          </div>
        </section>
      );
    if (!view || !valid) return null;
    if (view.close)
      return (
        <section className="reports-section">
          <h3>Day closed</h3>
          <p>
            Saved by {view.close.employeeName} ·{' '}
            {new Date(view.close.closedAt).toLocaleString('en-US', {
              timeZone: view.report.timeZone,
            })}{' '}
            ({view.report.timeZone}). These totals are frozen.
          </p>
          {(view.close.keptMoney ?? []).length > 0 && (
            <KeptList
              kept={view.close.keptMoney ?? []}
              total={keptTotal(view.close.keptMoney ?? [])}
            />
          )}
        </section>
      );
    const held = view.readiness.cancelledWithPayments ?? [];
    const blocking = held.filter((h) => h.blocks === true);
    return (
      <section className="reports-section" aria-label="Close readiness">
        <h3>Before closing</h3>
        {view.readiness.ready ? (
          <p>No unfinished work blocks this day.</p>
        ) : (
          <ul>
            {view.readiness.openOrders > 0 && (
              <li>{countOf(view.readiness.openOrders, 'unfinished order')}</li>
            )}
            {view.readiness.pendingPayments > 0 && (
              <li>{countOf(view.readiness.pendingPayments, 'pending payment')}</li>
            )}
            {view.readiness.pendingRefunds > 0 && (
              <li>{countOf(view.readiness.pendingRefunds, 'pending refund')}</li>
            )}
            {view.readiness.unsettledDrivers > 0 && (
              <li>{countOf(view.readiness.unsettledDrivers, 'unsettled driver')}</li>
            )}
            {blocking.length > 0 && (
              <li>
                {blocking.length === 1
                  ? '1 cancelled order still holds money'
                  : `${String(blocking.length)} cancelled orders still hold money`}
              </li>
            )}
          </ul>
        )}
        <p>
          Finish due orders, resolve pending card operations, and settle driver cash before closing.
          Orders scheduled for later days and drafts do not block close.
        </p>
        {held.length > 0 && (
          <div
            className="reports-warning"
            role={blocking.length > 0 ? 'alert' : undefined}
            aria-label="Cancelled orders that still hold money"
          >
            <p>
              <strong>Cancelled orders that still hold money.</strong> If the money went back to the
              customer, record it: Orders, the order, Payments, Undo or Refund. If the shop kept it
              on purpose (a deposit, a no-show charge), mark it kept. The day cannot close until
              each one is done.
            </p>
            <ul>
              {held.map((h) => {
                const name = heldName(h);
                const open = keeping?.orderId === h.orderId;
                return (
                  <li key={h.orderId}>
                    {name}
                    {h.businessDate !== undefined && h.businessDate !== view.report.businessDate
                      ? ` (${formatBusinessDate(h.businessDate)})`
                      : ''}
                    : {dollars(h.heldCents)}.{' '}
                    {h.kept ? (
                      <>
                        Kept by the shop. Marked by {h.kept.employeeName}: {h.kept.reason}
                      </>
                    ) : h.dayClosed === true ? (
                      'Its day is already closed, so it does not block this one.'
                    ) : (
                      <strong>Blocks the close.</strong>
                    )}
                    {h.blocks === true && canClose && !open && (
                      <div>
                        <button
                          type="button"
                          className="btn"
                          disabled={keeping?.busy === true}
                          onClick={() => {
                            setKeeping({
                              orderId: h.orderId,
                              heldCents: h.heldCents,
                              name,
                              reason: '',
                              key: crypto.randomUUID(),
                              busy: false,
                            });
                          }}
                        >
                          The shop kept this money
                        </button>
                      </div>
                    )}
                    {open && (
                      <KeepForm
                        keeping={keeping}
                        onChange={setKeeping}
                        onDone={() => {
                          setKeeping(undefined);
                          onRefresh();
                        }}
                        onDenied={onDenied}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {canClose && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={!view.readiness.ready}
            onClick={() => {
              setReviewed(view);
              onLock(true);
            }}
          >
            Close day
          </button>
        )}
      </section>
    );
  }
}

/** The review's till, or the one this screen saved when it is newer (no reload needed). */
function tillOf(view: BusinessDayReview, saved: Till | undefined): TillView | undefined {
  const till = view.till;
  if (till === undefined) return undefined;
  if (
    saved?.businessDate === view.report.businessDate &&
    saved.version > (till.saved?.version ?? 0)
  )
    return { ...till, saved };
  return till;
}

interface Keeping {
  orderId: string;
  heldCents: number;
  name: string;
  reason: string;
  /** One key per opened question: a retry after no answer cannot mark twice. */
  key: string;
  busy: boolean;
  error?: string | undefined;
}

/** "1 unsettled driver", "4 unsettled drivers". */
const countOf = (n: number, one: string) => `${String(n)} ${one}${n === 1 ? '' : 's'}`;

function KeepForm({
  keeping,
  onChange,
  onDone,
  onDenied,
}: {
  keeping: Keeping;
  onChange: (next: Keeping | undefined) => void;
  onDone: () => void;
  onDenied: (message: string) => void;
}) {
  const reason = keeping.reason.trim();
  async function send() {
    if (keeping.busy || reason === '') return;
    onChange({ ...keeping, busy: true, error: undefined });
    try {
      await keepHeldMoney(keeping.orderId, { heldCents: keeping.heldCents, reason }, keeping.key);
      onDone();
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        onDenied(cause.message);
        return;
      }
      onChange({ ...keeping, busy: false, error: `${describeError(cause)}.` });
    }
  }
  return (
    <div role="group" aria-label={`Mark ${keeping.name} kept`}>
      <p>
        Mark {dollars(keeping.heldCents)} on {keeping.name.toLowerCase()} as kept by the shop? Your
        name and reason are recorded. Only recording the money returned can undo this.
      </p>
      <label className="field">
        <span className="field-label">Why the shop kept it</span>
        <input
          className="input"
          value={keeping.reason}
          maxLength={200}
          disabled={keeping.busy}
          placeholder="e.g. Deposit kept, no-show charged"
          onChange={(e) => {
            onChange({ ...keeping, reason: e.target.value });
          }}
        />
      </label>
      {keeping.error !== undefined && (
        <p role="alert" className="banner banner-error">
          {keeping.error}
        </p>
      )}
      <div className="reports-range">
        <button
          type="button"
          className="btn btn-primary"
          disabled={keeping.busy || reason === ''}
          onClick={() => {
            void send();
          }}
        >
          {keeping.busy ? 'Saving…' : 'Mark kept'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={keeping.busy}
          onClick={() => {
            onChange(undefined);
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * "Order #57"; an order taken ahead and cancelled before its day has no number and no
 * business day (Q-79): "An order taken ahead".
 */
function heldName(h: { displayNumber: number | null; businessDate?: string | undefined }): string {
  if (h.displayNumber !== null) return `Order #${String(h.displayNumber)}`;
  return h.businessDate === undefined ? 'An order taken ahead' : 'An order';
}

/** On the saved close and its printout: why payments exceed sales by these amounts. */
function KeptList({ kept, total }: { kept: readonly HeldMoneyKept[]; total: number }) {
  return (
    <div aria-label="Money the shop kept">
      <p>
        <strong>Money the shop kept on cancelled orders: {dollars(total)}.</strong> Included in the
        payments above, not in sales.
      </p>
      <ul>
        {kept.map((k) => (
          <li key={k.orderId}>
            {heldName(k)}
            {k.businessDate === undefined ? '' : ` (${formatBusinessDate(k.businessDate)})`}:{' '}
            {dollars(k.heldCents)}. {k.reason}. Marked by {k.employeeName}.
          </li>
        ))}
      </ul>
    </div>
  );
}
