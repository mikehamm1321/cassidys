import { useEffect, useId, useRef, useState } from 'react';
import type { OrderSnapshot } from '@cassidys/contracts';
import { Button, Numpad, Sheet } from '@cassidys/ui';
import { formatPhoneForDisplay } from '@cassidys/domain';
import type { LocalOrder } from '../../outbox/types';
import { isConfirmed } from '../../sync/localOrder';
import { money } from '../menuView';
import { cashSuggestions } from '../PaySheet';
import type { TicketLineView } from '../ticketView';
import { OverrideSheet } from '../OverrideSheet';
import { useFileCredit } from '../useFileCredit';
import './finish-pay.css';

/** How the order is paid, as chosen on the sheet. Amounts are what the cashier entered. */
export type FinishChoice =
  | { method: 'HOLD' }
  | { method: 'CASH'; tenderedCents: number }
  | { method: 'CREDIT'; amountCents: number }
  /** ADR-0019: the credit on the customer's file, all of the total or a part (a manager's PIN). */
  | { method: 'CUSTOMER_CREDIT'; amountCents: number }
  /** The hub's own card reader (switched off at the shop, ADR-0014). */
  | { method: 'CARD' };

/** Where the order is after Done: in the kitchen, scheduled for later, or not fired. */
export type Kitchen =
  | { state: 'fired' }
  /** `at`: the time it is for, as staff read it. */
  | { state: 'scheduled'; at: string }
  /** The hub accepted the order but the kitchen does not have it (FIRE was refused). */
  | { state: 'notFired'; reason: string };

/** Retrying only the FIRE after it failed: in progress, and why the last try failed. */
interface Refire {
  firing?: boolean;
  fireProblem?: string;
}

/** Where Done has got to; the screen owns it, the sheet shows it. */
export type FinishStage =
  | {
      kind: 'choosing';
      /** The hub's total and revision the cashier is choosing for. */
      confirmed: { totalCents: number | null; revision: number | null };
      /** The order changed while the sheet was open: the choice was cleared. */
      changed?: boolean;
    }
  /** Sending the order, then recording the payment: the sheet cannot be closed. */
  | { kind: 'working' }
  /**
   * ADR-0019: sent; the hub asked for a manager's PIN for the payment by customer credit
   * (nothing is written yet). The PIN sheet is up; `note` when a first approval ran out.
   */
  | { kind: 'approving'; amountCents: number; challenge: string | undefined; note?: string }
  /**
   * Sent (and paid, unless `paid` is null): shown while there is something to read or do
   * (change to give, the rest still due, a kitchen that does not have the order).
   */
  | ({
      kind: 'result';
      paid: 'CASH' | 'CREDIT' | 'CUSTOMER_CREDIT' | null;
      changeCents: number;
      remainingCents: number;
      kitchen: Kitchen;
    } & Refire)
  /** Sent, but the payment is not recorded: why, and (when it can help) Record payment. */
  | ({ kind: 'unrecorded'; message: string; kitchen: Kitchen; canRecord: boolean } & Refire);

/** The result is final: nothing left on this order for the cashier here. */
export const resultGoesOn = (stage: FinishStage): boolean =>
  stage.kind === 'result' && stage.kitchen.state !== 'notFired' && stage.remainingCents === 0;

export interface FinishPaySheetProps {
  order: LocalOrder;
  lines: readonly TicketLineView[];
  /** What this cashier may choose besides On hold. */
  offers: { cash: boolean; credit: boolean; card: boolean };
  /**
   * ADR-0019: the order's customer from the file, given only while the hub is here and this
   * cashier records payments. The sheet reads the file's credit when it opens and offers
   * "Customer credit" while there is some.
   */
  customer?: { customerId: string; name: string } | undefined;
  stage: FinishStage;
  onDone: (choice: FinishChoice) => void;
  /** The manager approved the payment by customer credit (the PIN sheet's answer). */
  onApproved?: ((overrideId: string) => void) | undefined;
  /** The PIN sheet was closed without an approval: nothing was written. */
  onApprovalClosed?: (() => void) | undefined;
  /** Sent, payment not recorded: try the payment again (never the send). */
  onRecordAgain: () => void;
  /** Accepted but not fired: try the FIRE again (never the submit, never the payment). */
  onSendToKitchen: () => void;
  /** After the result was shown: on to the next order. */
  onNext: () => void;
  /** X, Escape, the backdrop: back to the order (refused while Done is on its way). */
  onClose: () => void;
}

type Method = FinishChoice['method'];

const TYPE_LABEL: Readonly<Record<OrderSnapshot['fulfillment']['type'], string>> = {
  DELIVERY: 'Delivery',
  PICKUP: 'Pickup',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};

const KEYS: Readonly<Record<string, Method>> = {
  F1: 'CASH',
  F2: 'CREDIT',
  F3: 'HOLD',
  F4: 'CARD',
  // ADR-0019: the next free key (the order screen behind keeps F5 to F8 off while a sheet is up).
  F5: 'CUSTOMER_CREDIT',
};
/**
 * Note 3 (owner, 2026-11-25): on a delivery, Cash is the driver's to collect. F1 is "Cash
 * (driver collects)", sent unpaid; there is no counter cash in Finish & pay and no F3.
 */
const DELIVERY_KEYS: Readonly<Record<string, Method>> = {
  F1: 'HOLD',
  F2: 'CREDIT',
  F4: 'CARD',
  F5: 'CUSTOMER_CREDIT',
};

/** What the cashier is told about the kitchen, by what the send did. */
export function kitchenWords(kitchen: Kitchen): string {
  return kitchen.state === 'fired'
    ? 'The order is in the kitchen.'
    : kitchen.state === 'scheduled'
      ? `Scheduled for ${kitchen.at}; the kitchen gets it then.`
      : `The order is saved, but the kitchen does NOT have it yet: ${kitchen.reason}`;
}

/** The kitchen does not have the order: said plainly, with the last retry's problem. */
function KitchenProblem({ stage }: { stage: { kitchen: Kitchen } & Refire }) {
  if (stage.kitchen.state !== 'notFired') return null;
  return (
    <div className="pos-banner pos-banner-error" role="alert">
      <p>{kitchenWords(stage.kitchen)}</p>
      <p>Press Send to kitchen again. Until then nothing prints in the kitchen.</p>
      {stage.fireProblem !== undefined && <p>{`Still not sent: ${stage.fireProblem}`}</p>}
    </div>
  );
}

/** A digit string from the pad as cents; empty means "the total" (the default). */
const entered = (digits: string, total: number): number => (digits === '' ? total : Number(digits));

/**
 * Wave 17 (the owner, 2026-11-13): one "Finish & pay". The order as the hub priced it, and
 * how it is paid: Cash (what was handed over), Credit (what was charged on the shop's own
 * card terminal) or On hold (paid later from the Orders board). Exactly one is chosen
 * before Done. Every amount shown comes from the hub: the lines and totals from its
 * quote, the change from its answer to the recorded payment. Nothing is sent before Done.
 */
export function FinishPaySheet({
  order,
  lines,
  offers,
  customer,
  stage,
  onDone,
  onApproved,
  onApprovalClosed,
  onRecordAgain,
  onSendToKitchen,
  onNext,
  onClose,
}: FinishPaySheetProps) {
  const quote =
    isConfirmed(order) && order.snapshot?.quote.ok === true ? order.snapshot.quote : null;
  const total = quote?.totalCents ?? null;
  const delivery = order.fulfillment.type === 'DELIVERY';
  /** Cash and Credit need the hub's total and an order the hub has in full. */
  const canPay = total !== null && total > 0 && order.queued === 0;
  // Note 3 (owner, 2026-11-25): a delivery's cash is collected by its driver, so Finish & pay
  // never records counter cash for one (the Pay sheet on a sent order still may, Q-83).
  const cashOffered = offers.cash && !delivery;
  const [method, setMethod] = useState<Method | null>(null);
  // Cash chosen, then the hub's answer changed: the choice goes.
  useEffect(() => {
    if (method === 'CASH' && !cashOffered) setMethod(null);
  }, [method, cashOffered]);
  const fileNoteId = useId();
  const [digits, setDigits] = useState('');
  // The approval step (ADR-0019) waits like the send does: nothing else can be pressed.
  const working = stage.kind === 'working' || stage.kind === 'approving';
  const choosing = stage.kind === 'choosing';
  /**
   * ADR-0019: the credit on the customer's file, read when the sheet opens, only when Cash
   * or Credit could be recorded too (the hub has the order in full, nothing queued).
   */
  const file = useFileCredit(
    customer !== undefined && offers.credit && canPay ? customer.customerId : undefined,
    1,
  );
  const fileCents = file.credit.state === 'known' ? file.credit.balanceCents : 0;
  const creditOffered = customer !== undefined && offers.credit && canPay && fileCents > 0;
  /** Never more than the file holds, never more than the total. */
  const creditMost = total === null ? 0 : Math.min(fileCents, total);
  // The credit's read failed or the file was emptied: the choice goes.
  useEffect(() => {
    if (method === 'CUSTOMER_CREDIT' && !creditOffered) setMethod(null);
  }, [method, creditOffered]);

  const choose = (next: Method) => {
    if (!choosing) return;
    if (next === 'CASH' && !(cashOffered && canPay)) return;
    if (next === 'CREDIT' && !(offers.credit && canPay)) return;
    if (next === 'CUSTOMER_CREDIT' && !creditOffered) return;
    if (next === 'CARD' && !offers.card) return;
    if (next !== method) setDigits('');
    setMethod(next);
  };

  /** An empty pad is the default: the total, or for credit the smaller of the file and the total. */
  const amount =
    total === null ? null : entered(digits, method === 'CUSTOMER_CREDIT' ? creditMost : total);
  const ready =
    method === 'HOLD' ||
    method === 'CARD' ||
    (method === 'CASH' && cashOffered && amount !== null && total !== null && amount >= total) ||
    (method === 'CREDIT' && amount !== null && total !== null && amount >= 1 && amount <= total) ||
    (method === 'CUSTOMER_CREDIT' &&
      creditOffered &&
      amount !== null &&
      Number.isSafeInteger(amount) &&
      amount >= 1 &&
      amount <= creditMost);
  const done = () => {
    if (!choosing || !ready) return;
    if (method === 'CASH' && amount !== null) onDone({ method, tenderedCents: amount });
    else if ((method === 'CREDIT' || method === 'CUSTOMER_CREDIT') && amount !== null)
      onDone({ method, amountCents: amount });
    else if (method === 'HOLD' || method === 'CARD') onDone({ method });
  };

  // F1 Cash, F2 Credit, F3 On hold; Enter is Done, or goes on after the change is shown,
  // also when a choice or a pad key has the focus (its own Enter would only press it again).
  // The sheet's own buttons (Close, Back, Done, Record payment) keep their Enter, so
  // nothing is pressed twice.
  const latest = useRef({ choose, done, stage, onNext, keys: delivery ? DELIVERY_KEYS : KEYS });
  latest.current = { choose, done, stage, onNext, keys: delivery ? DELIVERY_KEYS : KEYS };
  const start = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.altKey || event.metaKey || event.repeat) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const now = latest.current;
      const key = now.keys[event.key];
      if (key !== undefined) {
        event.preventDefault();
        now.choose(key);
        return;
      }
      if (event.key !== 'Enter') return;
      if (target?.closest('.ui-sheet-actions, .ui-sheet-head, input, textarea, select, a')) return;
      event.preventDefault();
      if (resultGoesOn(now.stage)) now.onNext();
      else if (now.stage.kind === 'choosing') now.done();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const attached = order.snapshot?.customer;
  const displayNumber = order.snapshot?.displayNumber ?? null;
  const orderWords = displayNumber === null ? 'this order' : `order #${String(displayNumber)}`;
  const pad = (label: string) =>
    total === null ? null : (
      <Numpad
        value={digits}
        onChange={setDigits}
        maxLength={7}
        label={label}
        display={money(amount ?? total)}
        displayLabel={label}
        disabled={!choosing}
        keyboardAnywhere={choosing}
        quick={
          method === 'CASH'
            ? [
                { label: `Exact ${money(total)}`, value: String(total) },
                ...cashSuggestions(total).map((bill) => ({
                  label: money(bill),
                  value: String(bill),
                })),
              ]
            : undefined
        }
      />
    );

  return (
    <Sheet
      open
      title="Finish & pay"
      size="full"
      dismissOnBackdrop={!working}
      // Not the close button: Enter typed after the amount must not close the sheet.
      initialFocusRef={start}
      onClose={() => {
        // Never while the order or its payment is on its way.
        if (!working) onClose();
      }}
      actions={
        resultGoesOn(stage) ? (
          <Button key="next" size="lg" shortcut="Enter" onClick={onNext}>
            Next order
          </Button>
        ) : stage.kind === 'result' || stage.kind === 'unrecorded' ? (
          <>
            <Button
              key="back"
              size="lg"
              variant="secondary"
              disabled={stage.firing === true}
              onClick={onClose}
            >
              Back to the order
            </Button>
            {stage.kitchen.state === 'notFired' && (
              <Button
                key="fire"
                size="lg"
                loading={stage.firing === true}
                onClick={onSendToKitchen}
              >
                Send to kitchen again
              </Button>
            )}
            {stage.kind === 'unrecorded' && stage.canRecord && (
              <Button
                key="again"
                size="lg"
                disabled={stage.firing === true}
                onClick={onRecordAgain}
              >
                Record payment
              </Button>
            )}
          </>
        ) : (
          <>
            {/* D-7: a grey Done with no word of why. Said until a way to pay is chosen. */}
            {method === null && !working && (
              <span key="why" className="pos-finish-pay-why" role="status">
                Choose how it is paid
              </span>
            )}
            <Button key="back" size="lg" variant="secondary" disabled={working} onClick={onClose}>
              Back to the order
            </Button>
            <Button
              key="done"
              size="lg"
              shortcut="Enter"
              loading={working}
              disabled={!ready || working}
              onClick={done}
            >
              Done
            </Button>
          </>
        )
      }
    >
      <div className="pos-finish-pay">
        <div className="pos-finish-pay-how" ref={start} tabIndex={-1}>
          {stage.kind === 'result' ? (
            <>
              <div className="pos-pay-result" role="status">
                {stage.paid === 'CASH' && stage.changeCents > 0 && (
                  <p className="pos-pay-change">
                    Change due <strong>{money(stage.changeCents)}</strong>
                  </p>
                )}
                {stage.paid !== null && (
                  <p>
                    {stage.paid === 'CASH'
                      ? stage.remainingCents > 0
                        ? 'Part paid in cash. Recorded.'
                        : 'Paid in cash. Recorded.'
                      : stage.paid === 'CUSTOMER_CREDIT'
                        ? stage.remainingCents > 0
                          ? 'Part paid with customer credit. Recorded.'
                          : 'Paid with customer credit. Recorded.'
                        : stage.remainingCents > 0
                          ? 'Part paid by credit card. Recorded.'
                          : 'Paid by credit card. Recorded.'}
                  </p>
                )}
                {stage.paid === null && (
                  <p>
                    {delivery ? 'Sent unpaid: the driver collects it.' : 'Sent unpaid (on hold).'}
                  </p>
                )}
                {stage.remainingCents > 0 && (
                  <p className="pos-pay-still">
                    {`Still due ${money(stage.remainingCents)}: go back to the order and press Pay for the rest.`}
                  </p>
                )}
                {stage.kitchen.state !== 'notFired' && <p>{kitchenWords(stage.kitchen)}</p>}
              </div>
              <KitchenProblem stage={stage} />
            </>
          ) : stage.kind === 'unrecorded' ? (
            <>
              <p className="pos-banner pos-banner-error" role="alert">
                {stage.message}
              </p>
              <KitchenProblem stage={stage} />
            </>
          ) : (
            <>
              {stage.kind === 'choosing' && stage.changed === true && (
                <p className="pos-banner pos-banner-warning" role="alert">
                  This order changed. Check the total and choose again.
                </p>
              )}
              <div className="pos-finish-pay-methods" role="group" aria-label="How it is paid">
                {delivery && (
                  <Button
                    size="lg"
                    variant={method === 'HOLD' ? 'primary' : 'secondary'}
                    aria-pressed={method === 'HOLD'}
                    shortcut="F1"
                    disabled={working}
                    onClick={() => {
                      choose('HOLD');
                    }}
                  >
                    {/* Note 3 (owner, 2026-11-25): sent unpaid; the driver receipt says COLLECT. */}
                    Cash (driver collects)
                  </Button>
                )}
                {cashOffered && (
                  <Button
                    size="lg"
                    variant={method === 'CASH' ? 'primary' : 'secondary'}
                    aria-pressed={method === 'CASH'}
                    shortcut="F1"
                    disabled={working || !canPay}
                    onClick={() => {
                      choose('CASH');
                    }}
                  >
                    Cash
                  </Button>
                )}
                {offers.credit && (
                  <Button
                    size="lg"
                    variant={method === 'CREDIT' ? 'primary' : 'secondary'}
                    aria-pressed={method === 'CREDIT'}
                    shortcut="F2"
                    disabled={working || !canPay}
                    onClick={() => {
                      choose('CREDIT');
                    }}
                  >
                    Credit
                  </Button>
                )}
                {creditOffered && (
                  <Button
                    size="lg"
                    variant={method === 'CUSTOMER_CREDIT' ? 'primary' : 'secondary'}
                    aria-pressed={method === 'CUSTOMER_CREDIT'}
                    aria-describedby={fileNoteId}
                    shortcut="F5"
                    disabled={working || !canPay}
                    onClick={() => {
                      choose('CUSTOMER_CREDIT');
                    }}
                  >
                    Customer credit
                  </Button>
                )}
                {offers.card && (
                  <Button
                    size="lg"
                    variant={method === 'CARD' ? 'primary' : 'secondary'}
                    aria-pressed={method === 'CARD'}
                    shortcut="F4"
                    disabled={working}
                    onClick={() => {
                      choose('CARD');
                    }}
                  >
                    Pay by card
                  </Button>
                )}
                {/* The owner, 2026-11-23: On hold is for pickup and dine-in. A delivery sent
                    unpaid is the same choice under its true name, first in its row. */}
                {!delivery && (
                  <Button
                    size="lg"
                    variant={method === 'HOLD' ? 'primary' : 'secondary'}
                    aria-pressed={method === 'HOLD'}
                    shortcut="F3"
                    disabled={working}
                    onClick={() => {
                      choose('HOLD');
                    }}
                  >
                    On hold
                  </Button>
                )}
              </div>
              {creditOffered && (
                <p id={fileNoteId} className="pos-pay-hint">
                  {`Customer credit: ${money(fileCents)} on file`}
                </p>
              )}
              {(offers.cash || offers.credit) && !canPay && (
                <p className="pos-pay-hint" role="status">
                  {order.queued > 0 || total === null
                    ? 'The hub does not have this order in full yet: put it on hold, and record the payment from Orders (F9) once it has.'
                    : 'Nothing to pay on this order: put it on hold.'}
                </p>
              )}
              {method === 'CASH' && total !== null && amount !== null && (
                <>
                  {pad('Cash handed over')}
                  <p className="pos-pay-hint">
                    {amount >= total
                      ? 'The hub works out the change when you press Done.'
                      : `Type the cash handed over (at least ${money(total)}).`}
                  </p>
                </>
              )}
              {method === 'CREDIT' && total !== null && amount !== null && (
                <>
                  {pad('Credit charged')}
                  <p className="pos-pay-hint">
                    {amount > total
                      ? `Cannot be more than the total, ${money(total)}.`
                      : amount < 1
                        ? 'Type the amount charged on the card terminal.'
                        : amount < total
                          ? 'Charge this on the card terminal first. The rest stays due on the order.'
                          : 'Charge this on the card terminal first, then press Done.'}
                  </p>
                </>
              )}
              {method === 'CUSTOMER_CREDIT' && total !== null && amount !== null && (
                <>
                  {pad('Customer credit to use')}
                  <p
                    className={
                      amount > creditMost || amount < 1 ? 'pos-pay-hint pos-error' : 'pos-pay-hint'
                    }
                    role={amount > creditMost ? 'alert' : undefined}
                  >
                    {amount > fileCents
                      ? `${customer?.name ?? 'The customer'} has ${money(fileCents)} credit on file: no more than that can be used.`
                      : amount > total
                        ? `Cannot be more than the total, ${money(total)}.`
                        : amount < 1
                          ? 'Type the amount of credit to use.'
                          : amount < total
                            ? `Done sends the order, then a manager's PIN approves ${money(amount)} of credit. The rest stays due on the order.`
                            : `Done sends the order, then a manager's PIN approves ${money(amount)} of credit.`}
                  </p>
                </>
              )}
              {method === 'HOLD' && (
                <p className="pos-pay-hint">
                  {delivery
                    ? `Sent to the kitchen unpaid. The driver collects ${total === null ? 'the total' : money(total)} at the door.`
                    : 'Sent to the kitchen unpaid. Take the payment later from Orders (F9).'}
                </p>
              )}
              {method === 'CARD' && (
                <p className="pos-pay-hint">Done sends the order, then the card reader opens.</p>
              )}
              {stage.kind === 'working' && <p role="status">Sending the order…</p>}
              {stage.kind === 'approving' && (
                <p role="status">Waiting for a manager&apos;s PIN for the customer credit…</p>
              )}
            </>
          )}
        </div>
        <section className="pos-finish-pay-summary" aria-label="Order summary">
          <p className="pos-finish-pay-type">
            <strong>{TYPE_LABEL[order.fulfillment.type]}</strong>
            {order.fulfillment.tableNumber !== undefined && (
              <span> · table {order.fulfillment.tableNumber}</span>
            )}
            {order.fulfillment.scheduledAt !== undefined && <span> · scheduled</span>}
          </p>
          {attached && (
            <p className="pos-finish-pay-customer">
              {attached.name}
              {attached.phone && <span> · {formatPhoneForDisplay(attached.phone.number)}</span>}
            </p>
          )}
          <ol className="pos-finish-pay-lines">
            {lines.map((line) => (
              <li key={line.lineId}>
                <span className="pos-finish-pay-qty">{line.quantity} ×</span>
                <span className="pos-finish-pay-name">
                  {line.name}
                  {line.modifiers !== '' && <small>{line.modifiers}</small>}
                  {/* Typed by staff: text only (React escapes it). */}
                  {line.note !== undefined && <small>Note: {line.note}</small>}
                </span>
                <span className="pos-finish-pay-cents">
                  {line.priced === undefined ? '—' : money(line.priced.extendedCents)}
                </span>
              </li>
            ))}
          </ol>
          {order.fulfillment.note !== undefined && order.fulfillment.note.trim() !== '' && (
            <p className="pos-finish-pay-note">Order note: {order.fulfillment.note.trim()}</p>
          )}
          {quote === null ? (
            <p className="pos-muted" role="status">
              Totals come from the hub, which does not have this order in full yet.
            </p>
          ) : (
            <dl className="pos-finish-pay-totals">
              <div>
                <dt>Items</dt>
                <dd>{money(quote.subtotalCents)}</dd>
              </div>
              {quote.adjustments.map((a) => (
                <div key={a.id}>
                  <dt>{a.label}</dt>
                  <dd>{money(a.cents)}</dd>
                </div>
              ))}
              {quote.fees.map((f) => (
                <div key={f.label}>
                  <dt>{f.label}</dt>
                  <dd>{money(f.cents)}</dd>
                </div>
              ))}
              <div>
                <dt>Tax</dt>
                <dd>{money(quote.taxCents)}</dd>
              </div>
              <div className="pos-finish-pay-total">
                <dt>Total</dt>
                <dd>{money(quote.totalCents)}</dd>
              </div>
            </dl>
          )}
        </section>
      </div>
      {stage.kind === 'approving' && (
        <OverrideSheet
          permission="CUSTOMER_CREDIT"
          // Recorded with the approval: the amount and the order, never the customer's name.
          what={`${money(stage.amountCents)} customer credit on ${orderWords}`}
          shown={`${money(stage.amountCents)} of ${customer === undefined ? "the customer's" : `${customer.name}'s`} credit on ${orderWords}`}
          note={stage.note}
          challenge={stage.challenge}
          onApproved={(overrideId) => {
            onApproved?.(overrideId);
          }}
          onClose={() => {
            onApprovalClosed?.();
          }}
        />
      )}
    </Sheet>
  );
}
