import { useEffect, useRef, useState } from 'react';
import type {
  CompleteTicketRequest,
  CompletedTicketResult,
  FulfillmentStatus,
  FulfillmentType,
  OrderSnapshot,
  PaymentStatus,
} from '@cassidys/contracts';
import { Button, Numpad, Sheet } from '@cassidys/ui';
import { ApiError, describeError, idempotencyKey } from '../api';
import { completeTicket, getOrderTenders } from '../api/tenders';
import { money } from '../order/menuView';
import { cashSuggestions } from '../order/PaySheet';
import { snapshotOrderLabel } from './orderName';

/** Note 12: the order types whose board steps give way to one Complete ticket. */
const TICKET_TYPES: ReadonlySet<FulfillmentType> = new Set(['PICKUP', 'DINE_IN']);
/** The statuses the hub completes a ticket from (the kitchen has the order). */
const TICKET_FROM: ReadonlySet<FulfillmentStatus> = new Set([
  'IN_PRODUCTION',
  'READY',
  'PICKED_UP',
  'SERVED',
]);
const PAID: ReadonlySet<PaymentStatus> = new Set([
  'PAID',
  'COMPED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
]);

/** A pickup or dine-in order: its step buttons are replaced by Complete ticket (note 12). */
export const completesByTicket = (type: FulfillmentType): boolean => TICKET_TYPES.has(type);

/** Whether Complete ticket is offered on this order now. */
export const ticketCompletable = (s: OrderSnapshot): boolean =>
  completesByTicket(s.fulfillment.type) && TICKET_FROM.has(s.fulfillmentStatus);

/** Already paid in full: Complete ticket completes with one tap, no payment. */
export const ticketPaid = (s: OrderSnapshot): boolean => PAID.has(s.paymentStatus);

/** One press of Done: its key and its body, so a retry sends exactly the same thing. */
interface Press {
  key: string;
  body: CompleteTicketRequest;
}

/** Complete an order that is already paid (no sheet): one request, its own key. */
export function completePaidTicket(order: OrderSnapshot): Promise<CompletedTicketResult> {
  return completeTicket({ orderId: order.id, expectedRevision: order.revision }, idempotencyKey());
}

export interface CompleteTicketSheetProps {
  order: OrderSnapshot;
  /** The hub completed the order (with the change to give, when cash was handed over). */
  onCompleted: (result: CompletedTicketResult) => void;
  /** A part was paid: the order stays open with the rest due. */
  onPartPaid?: (() => void) | undefined;
  onClose: () => void;
}

type Balance =
  | { state: 'reading' }
  | { state: 'known'; dueCents: number; revision: number }
  | {
      state: 'unknown';
    };

/**
 * Note 12 (owner, 2026-11-25): "complete ticket - cash/credit, amount, done". What is due
 * comes from the hub; Done sends the payment and the completion as one request (the hub
 * does both in one transaction, and prints the receipt). Credit for less than is due records
 * that part and keeps the sheet up with the rest.
 */
export function CompleteTicketSheet({
  order,
  onCompleted,
  onPartPaid,
  onClose,
}: CompleteTicketSheetProps) {
  const [balance, setBalance] = useState<Balance>({ state: 'reading' });
  const [method, setMethod] = useState<'CASH' | 'CREDIT' | null>(null);
  const [digits, setDigits] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** A press the hub did not answer: Try again sends this same one. */
  const [unanswered, setUnanswered] = useState<Press | null>(null);
  const mounted = useRef(true);
  // Set again on every mount: a development build mounts, unmounts and mounts once more
  // (strict mode), and a ref left false would drop every answer from the hub.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const read = () => {
    setBalance({ state: 'reading' });
    getOrderTenders(order.id).then(
      (list) => {
        if (mounted.current)
          setBalance({ state: 'known', dueCents: list.dueCents, revision: list.orderRevision });
      },
      () => {
        if (mounted.current) setBalance({ state: 'unknown' });
      },
    );
  };
  useEffect(read, [order.id]);

  const due = balance.state === 'known' ? balance.dueCents : null;
  const amount = due === null ? null : digits === '' ? due : Number(digits);
  const ready =
    due !== null &&
    due > 0 &&
    amount !== null &&
    unanswered === null &&
    ((method === 'CASH' && amount >= due) || (method === 'CREDIT' && amount >= 1 && amount <= due));

  const send = async (press: Press) => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await completeTicket(press.body, press.key);
      if (!mounted.current) return;
      setBusy(false);
      setUnanswered(null);
      if (result.completed) {
        onCompleted(result);
        return;
      }
      // A part was recorded: the rest is due, asked of the hub again.
      setMethod(null);
      setDigits('');
      setBalance({
        state: 'known',
        dueCents: result.remainingCents,
        revision: result.orderRevision,
      });
      onPartPaid?.();
    } catch (error) {
      if (!mounted.current) return;
      setBusy(false);
      // A clear refusal: nothing was written. Anything else may have been: same press again.
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        setUnanswered(null);
        setProblem(describeError(error));
        read();
      } else {
        setUnanswered(press);
        setProblem(
          'The hub did not answer, so this may not be recorded yet. Press Try again: it sends the same press and cannot be recorded twice.',
        );
      }
    }
  };

  const done = () => {
    // `ready` already says the amount and the method are there (TypeScript reads it too).
    if (!ready || balance.state !== 'known') return;
    const whole = method === 'CASH' || amount === balance.dueCents;
    const body: CompleteTicketRequest = {
      orderId: order.id,
      expectedRevision: balance.revision,
      payment:
        method === 'CASH'
          ? { tender: 'CASH', amountCents: balance.dueCents, tenderedCents: amount }
          : whole
            ? { tender: 'CREDIT', amountCents: amount }
            : { tender: 'CREDIT', amountCents: amount, dueCents: balance.dueCents },
    };
    void send({ key: idempotencyKey(), body });
  };

  const label = snapshotOrderLabel(order);
  return (
    <Sheet
      open
      title={`Complete ticket · order ${label}`}
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissOnBackdrop={!busy}
      actions={
        <>
          <Button size="lg" variant="secondary" disabled={busy} onClick={onClose}>
            Back
          </Button>
          {unanswered !== null ? (
            <Button
              size="lg"
              loading={busy}
              onClick={() => {
                void send(unanswered);
              }}
            >
              Try again
            </Button>
          ) : (
            <Button size="lg" shortcut="Enter" loading={busy} disabled={!ready} onClick={done}>
              Done
            </Button>
          )}
        </>
      }
    >
      {balance.state === 'reading' && <p role="status">Asking the hub what is due…</p>}
      {balance.state === 'unknown' && (
        <p className="pos-banner pos-banner-error" role="alert">
          The hub did not answer, so this screen cannot show what is due. Close this and try again.
        </p>
      )}
      {due !== null && <p className="pos-pay-still">{`Still due ${money(due)}`}</p>}
      {problem !== null && (
        <p className="pos-banner pos-banner-error" role="alert">
          {problem}
        </p>
      )}
      <div className="pos-finish-pay-methods" role="group" aria-label="How it is paid">
        <Button
          size="lg"
          variant={method === 'CASH' ? 'primary' : 'secondary'}
          aria-pressed={method === 'CASH'}
          disabled={busy || due === null || due === 0 || unanswered !== null}
          onClick={() => {
            if (method !== 'CASH') setDigits('');
            setMethod('CASH');
          }}
        >
          Cash
        </Button>
        <Button
          size="lg"
          variant={method === 'CREDIT' ? 'primary' : 'secondary'}
          aria-pressed={method === 'CREDIT'}
          disabled={busy || due === null || due === 0 || unanswered !== null}
          onClick={() => {
            if (method !== 'CREDIT') setDigits('');
            setMethod('CREDIT');
          }}
        >
          Credit
        </Button>
      </div>
      {method !== null && due !== null && amount !== null && (
        <>
          <Numpad
            value={digits}
            onChange={setDigits}
            maxLength={7}
            label={method === 'CASH' ? 'Cash handed over' : 'Credit charged'}
            display={money(amount)}
            displayLabel={method === 'CASH' ? 'Cash handed over' : 'Credit charged'}
            disabled={busy || unanswered !== null}
            keyboardAnywhere
            quick={
              method === 'CASH'
                ? [
                    { label: `Exact ${money(due)}`, value: String(due) },
                    ...cashSuggestions(due).map((bill) => ({
                      label: money(bill),
                      value: String(bill),
                    })),
                  ]
                : undefined
            }
          />
          <p className="pos-pay-hint">
            {method === 'CASH'
              ? amount >= due
                ? 'Done records the cash, completes the order and prints the receipt.'
                : `Type the cash handed over (at least ${money(due)}).`
              : amount > due
                ? `Cannot be more than ${money(due)}.`
                : amount < 1
                  ? 'Type the amount charged on the card terminal.'
                  : amount < due
                    ? 'Charge this on the card terminal first. The rest stays due on the order.'
                    : 'Charge this on the card terminal first, then press Done.'}
          </p>
        </>
      )}
    </Sheet>
  );
}
