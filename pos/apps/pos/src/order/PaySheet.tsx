import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Numpad, Sheet } from '@cassidys/ui';
import {
  getOrderTenders,
  type RecordedCustomerCreditResult,
  type RecordedTenderResult,
} from '../api';
import { money } from './menuView';
import { OverrideSheet } from './OverrideSheet';
import { SplitChooser, type PayLine } from './SplitChooser';
import { useFileCredit } from './useFileCredit';
import {
  approvedCreditPress,
  CREDIT_APPROVAL_SPENT,
  deniedText,
  isCreditPress,
  newCreditPress,
  newTenderPress,
  paymentRefusalText,
  useTenderPress,
  withChallenge,
  type AnyPress,
  type CreditPress,
} from './finish/tenderPress';

export type { PayLine } from './SplitChooser';

/** ADR-0019: a payment by customer credit as this sheet shows it, beside Cash and Credit. */
export type CustomerCreditPaid = RecordedCustomerCreditResult & { tender: 'CUSTOMER_CREDIT' };
/** What the hub recorded for one press on this sheet. */
export type PaySheetResult = RecordedTenderResult | CustomerCreditPaid;

export interface PaySheetProps {
  orderId: string;
  displayNumber: number | null;
  /**
   * The order total on the order screen. Never offered as the amount to pay: the sheet asks
   * the hub what is due. It only decides whether `lines` still describe the balance.
   */
  dueCents: number;
  /**
   * A delivery's cash is the driver's once the driver has left with it (Q-83, Q-88). The hub says whether the
   * counter may take it (`counterCashAllowed`); a hub that does not say: Credit only.
   */
  delivery: boolean;
  /** The order's lines, for a split by item. */
  lines?: readonly PayLine[] | undefined;
  /** Why no payment can be recorded right now (changes waiting for the hub). */
  blocked?: string | undefined;
  /**
   * R-76: while `blocked`, the cashier says what was taken, so the terminal can keep a
   * reminder until it is recorded. Without it no "taken" button is offered. Nothing is
   * recorded and no amount is passed: the sheet may not know what is due.
   */
  onTaken?: ((method: 'CASH' | 'CREDIT') => void) | undefined;
  /**
   * ADR-0019: the order's customer from the file. Given only while the hub is here; the sheet
   * reads the file's credit when it opens and offers "Customer credit" while there is some.
   * `name` is shown to the cashier and the manager, never recorded with the approval.
   */
  customer?: { customerId: string; name: string } | undefined;
  /** The hub recorded a payment (the whole balance or one part); the caller reloads the order. */
  onPaid: (result: PaySheetResult) => void;
  onClose: () => void;
}

/** Bills a customer is likely to hand over for this amount, smallest first, without repeats. */
export function cashSuggestions(dueCents: number): number[] {
  const up = (step: number) => Math.ceil(dueCents / step) * step;
  const out: number[] = [];
  for (const amount of [up(100), up(500), up(1000), up(2000), up(5000), up(10000)])
    if (amount > dueCents && !out.includes(amount)) out.push(amount);
  return out.slice(0, 4);
}

/**
 * One press: its key and the whole record, so asking again can only send the same thing. A
 * press of customer credit is one request too: the approved one has a key of its own.
 */
type Press = AnyPress;

/**
 * What the order still owes and the revision that belongs to: both always from the hub
 * (its payment list, or its answer to a payment this sheet just recorded), never from the
 * order screen and never worked out here. `partPaid`: the hub has a payment on the order.
 */
type Balance =
  | {
      state: 'known';
      dueCents: number;
      revision: number;
      partPaid: boolean;
      /** The hub's `counterCashAllowed`; undefined when it did not say (an older hub). */
      counterCash?: boolean | undefined;
    }
  | { state: 'reading' }
  | { state: 'unknown' };

/** A chosen split: its shares in order, and which one is taken next. */
interface Plan {
  shares: number[];
  next: number;
}

const HUB_AWAY =
  'The hub did not answer, so this payment may not be recorded yet. Press Try again: it sends the same record and cannot be recorded twice. Or close this and press Pay again later: the screen asks the hub what is still due before it offers anything.';
const BALANCE_UNKNOWN =
  'The hub did not answer, so this screen cannot show what is still due. Nothing can be recorded until it does.';
const NOTHING_DUE =
  'Nothing is due on this order now: it is paid, closed, or a card payment is in progress. Close this and check the order.';

const sum = (amounts: readonly number[]) => amounts.reduce((total, amount) => total + amount, 0);

/** What the order still owes after a recorded payment; an answer saved before split checks has none. */
const leftAfter = (saved: PaySheetResult): number =>
  (saved as Partial<PaySheetResult>).remainingCents ?? 0;

/**
 * M6-T06 (ADR-0014): the cashier says how the order was paid. Cash: tap what the customer
 * handed over and read the change. Credit: the card was charged on the shop's own card
 * terminal. The POS charges nothing; the hub records the payment once.
 *
 * After a press no other choice can be pressed until the hub answers: a lost reply (or any
 * answer that is not a clear refusal: a busy hub, an ended session) is asked again with the
 * same key and the same record, so one press can never become two payments or change its
 * kind or amount. The cashier can always close the sheet and look at the order instead; the
 * hub records a payment only once.
 *
 * M6-T07b, a split check. The card is charged on the shop's terminal before Credit is
 * pressed, so an amount on this screen that the hub would refuse is already a wrong charge.
 * Hence: the sheet asks the hub what is due (and at which revision) every time it opens,
 * after every refusal, and after a press that had to be sent again (a replayed answer can
 * be older than the order); until the hub has answered nothing can be pressed. Every record
 * names that balance and revision, and the hub records it only if both are still its own.
 * The balance can be shared (evenly, by a typed amount, by item); each share is its own
 * payment, and a plan is used only while its remaining shares add up to the hub's balance.
 */
export function PaySheet({
  orderId,
  displayNumber,
  dueCents,
  delivery,
  lines,
  blocked,
  onTaken,
  customer,
  onPaid,
  onClose,
}: PaySheetProps) {
  const [balance, setBalance] = useState<Balance>({ state: 'reading' });
  /** Each increase asks the hub once for the balance; the first is the sheet opening. */
  const [asked, setAsked] = useState(1);
  const [chosen, setPlan] = useState<Plan | null>(null);
  /** The cash part recorded just before this one: its change stays on screen. */
  const [last, setLast] = useState<PaySheetResult | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [press, setPress] = useState<Press | null>(null);
  /** One request at a time, whatever was tapped or typed twice (shared with Finish & pay). */
  const tenders = useTenderPress();
  const busy = tenders.busy;
  const [problem, setProblem] = useState<{ text: string; retry: boolean } | null>(null);
  const [result, setResult] = useState<PaySheetResult | null>(null);
  const [other, setOther] = useState<string | null>(null);
  /**
   * ADR-0019: the credit on the customer's file, read with the balance (and again whenever
   * the balance is asked again). Not read with changes still queued: nothing can be recorded.
   */
  const file = useFileCredit(blocked === undefined ? customer?.customerId : undefined, asked);
  /** The credit amount pad: null while closed; "" is the default amount. Digits of cents. */
  const [creditDigits, setCreditDigits] = useState<string | null>(null);
  /** The hub asked for a manager's PIN for the credit press on screen. */
  const [approval, setApproval] = useState<{
    challenge: string | undefined;
    note?: string | undefined;
  } | null>(null);
  const creditOpenerId = useId();
  const creditHintId = useId();
  /** Focus goes back to "Customer credit" when its pad is left with Back. */
  const [refocusCredit, setRefocusCredit] = useState(false);
  useEffect(() => {
    if (!refocusCredit) return;
    setRefocusCredit(false);
    document.getElementById(creditOpenerId)?.focus();
  }, [refocusCredit, creditOpenerId]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // The balance and the revision it belongs to, read from the hub in one answer.
  useEffect(() => {
    let live = true;
    getOrderTenders(orderId).then(
      (list) => {
        if (!live) return;
        const sent = list as Partial<typeof list>;
        setBalance(
          Number.isSafeInteger(sent.dueCents) &&
            Number.isSafeInteger(sent.orderRevision) &&
            list.dueCents >= 0 &&
            list.orderRevision > 0
            ? {
                state: 'known',
                dueCents: list.dueCents,
                revision: list.orderRevision,
                partPaid: list.payments.some((payment) => !payment.undone),
                counterCash:
                  typeof sent.counterCashAllowed === 'boolean'
                    ? sent.counterCashAllowed
                    : undefined,
              }
            : { state: 'unknown' },
        );
      },
      () => {
        if (live) setBalance({ state: 'unknown' });
      },
    );
    return () => {
      live = false;
    };
  }, [asked, orderId]);
  const readBalance = () => {
    setBalance({ state: 'reading' });
    setAsked((n) => n + 1);
  };

  const due = balance.state === 'known' ? balance.dueCents : 0;
  /** The chosen split, only while its remaining shares are exactly the hub's balance. */
  const plan =
    chosen !== null && balance.state === 'known' && sum(chosen.shares.slice(chosen.next)) === due
      ? chosen
      : null;
  /** What is still owed after the payment on screen; null until the hub has said. */
  const remaining = result === null || balance.state !== 'known' ? null : due;
  const next = () => {
    setLast(result);
    setResult(null);
    setPress(null);
    setOther(null);
    setCreditDigits(null);
    setProblem(null);
  };
  // Install before the recorded state is painted: a fast Enter must work as soon as
  // the customer change and the button are visible, without a passive-effect gap. After a
  // part, Enter goes on to the next payment (it records nothing); after the last, it closes.
  useLayoutEffect(() => {
    if (result === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      if (remaining === null) return;
      if (remaining > 0) next();
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [result, remaining, onClose]);

  /** What this press would record: the next share of the split, or the whole balance. */
  const amount = plan === null ? due : (plan.shares[plan.next] ?? due);
  const suggestions = useMemo(() => cashSuggestions(amount), [amount]);

  /**
   * ADR-0019: a payment by the customer's credit. The first request has no approval: the hub
   * answers that a manager's PIN is needed (nothing written), the PIN sheet opens, and the
   * approved request goes as a NEW request with its own key. A lost reply is asked again only
   * with the same request and the same key.
   */
  const sendCredit = async (pressed: CreditPress, again = false) => {
    if (tenders.sending()) return;
    setPress(pressed);
    setProblem(null);
    const outcome = await tenders.recordCredit(pressed);
    if (outcome.kind === 'busy' || !mounted.current) return;
    if (outcome.kind === 'recorded') {
      const saved = outcome.saved;
      if (again) readBalance();
      else {
        setBalance((before) => ({
          state: 'known',
          dueCents: saved.remainingCents,
          revision: saved.orderRevision,
          partPaid: true,
          counterCash: before.state === 'known' ? before.counterCash : undefined,
        }));
        // What is left on the file, by the hub's own answer: never worked out here.
        file.use(saved.balanceCents);
      }
      const shown: CustomerCreditPaid = { ...saved, tender: 'CUSTOMER_CREDIT' };
      setPlan((current) => (current === null ? null : { ...current, next: current.next + 1 }));
      setLast(null);
      setCreditDigits(null);
      setResult(shown);
      onPaid(shown);
    } else if (outcome.kind === 'approval') {
      // Nothing was written. The press stays (everything else stays locked) until the PIN.
      setPress(withChallenge(pressed, outcome.challenge));
      setApproval({ challenge: outcome.challenge });
    } else if (
      outcome.kind === 'refused' &&
      outcome.error.code === 'TENDER_APPROVAL_SPENT' &&
      pressed.credit.overrideId !== undefined
    ) {
      // The approval ran out before it was used: nothing written. The PIN again, and then
      // once more a new request with a key of its own.
      setApproval({ challenge: pressed.challenge, note: CREDIT_APPROVAL_SPENT });
    } else if (outcome.kind === 'refused' || (outcome.kind === 'denied' && !again)) {
      setPress(null);
      setChoosing(false);
      setOther(null);
      setCreditDigits(null);
      setProblem({
        text:
          outcome.kind === 'refused'
            ? paymentRefusalText(outcome.error, customer?.name)
            : deniedText(outcome.error),
        retry: false,
      });
      readBalance();
    } else
      setProblem({
        text: outcome.kind === 'denied' ? `${deniedText(outcome.error)} ${HUB_AWAY}` : HUB_AWAY,
        retry: true,
      });
  };

  const send = async (pressed: Press, again = false) => {
    if (isCreditPress(pressed)) {
      await sendCredit(pressed, again);
      return;
    }
    if (tenders.sending()) return;
    setPress(pressed);
    setProblem(null);
    const outcome = await tenders.record(pressed);
    if (outcome.kind === 'busy' || !mounted.current) return;
    if (outcome.kind === 'recorded') {
      const saved = outcome.saved;
      // The answer to a first press is the hub's balance right now. The answer to a press
      // sent again may be the one saved the first time, older than the order: ask the hub.
      if (again) readBalance();
      else
        setBalance((before) => ({
          state: 'known',
          dueCents: leftAfter(saved),
          revision: saved.orderRevision,
          partPaid: true,
          // A payment does not move the order onto or off a run.
          counterCash: before.state === 'known' ? before.counterCash : undefined,
        }));
      setPlan((current) => (current === null ? null : { ...current, next: current.next + 1 }));
      setLast(null);
      setResult(saved);
      onPaid(saved);
    } else if (outcome.kind === 'refused') {
      // A clear refusal: the cashier may choose again, but only from what the hub says is
      // due now. (A plan survives only if it still adds up to that balance.)
      setPress(null);
      setChoosing(false);
      setOther(null);
      setProblem({ text: paymentRefusalText(outcome.error), retry: false });
      readBalance();
    }
    // Signed out or not allowed, on a first press: this request recorded nothing, so the
    // cashier may choose again from the hub's balance, as after a refusal.
    else if (outcome.kind === 'denied' && !again) {
      setPress(null);
      setChoosing(false);
      setOther(null);
      setProblem({ text: deniedText(outcome.error), retry: false });
      readBalance();
    }
    // No answer, a hub error, "still working on it", or a sign-in that ended after a press
    // that had no answer: the record may exist. Only the same press can be sent again.
    else
      setProblem({
        text: outcome.kind === 'denied' ? `${deniedText(outcome.error)} ${HUB_AWAY}` : HUB_AWAY,
        retry: true,
      });
  };
  const locked = busy || press !== null || blocked !== undefined;
  const choose = (tender: 'CASH' | 'CREDIT', tenderedCents?: number) => {
    if (locked || result !== null || balance.state !== 'known' || amount <= 0) return;
    void send(
      newTenderPress({
        orderId,
        expectedRevision: balance.revision,
        tender,
        amountCents: amount,
        ...(tenderedCents === undefined ? {} : { tenderedCents }),
        // Every record names the balance the hub gave: the hub takes the amount (the whole
        // of it or a part) only while that is still its own balance.
        dueCents: balance.dueCents,
      }),
    );
  };
  /**
   * ADR-0019: "Customer credit" beside Cash and Credit, only while the hub has said what is
   * due, the order's customer's file holds credit by the hub's own read, and nothing waits in
   * this terminal's queue. Never noted for later: it needs the balance and the approval.
   */
  const fileCents = file.credit.state === 'known' ? file.credit.balanceCents : 0;
  const creditOffered =
    customer !== undefined &&
    blocked === undefined &&
    balance.state === 'known' &&
    due > 0 &&
    result === null &&
    fileCents > 0;
  /** Never more than the file holds, never more than is due. */
  const creditMost = Math.min(fileCents, due);
  /** The smaller of the file and what this press is for (the next share of a split, or all). */
  const creditDefault = Math.min(fileCents, amount);
  const creditCents =
    creditDigits === null || creditDigits === '' ? creditDefault : Number(creditDigits);
  const creditReady =
    Number.isSafeInteger(creditCents) && creditCents >= 1 && creditCents <= creditMost;
  const useCredit = () => {
    // `creditOffered` holds only while the hub's balance is known.
    if (locked || !creditOffered || !creditReady) return;
    void sendCredit(
      newCreditPress({
        orderId,
        expectedRevision: balance.revision,
        amountCents: creditCents,
        // Always the balance the hub gave: the hub takes the credit only while it is its own.
        dueCents: balance.dueCents,
      }),
    );
  };
  const who = customer?.name ?? 'The customer';
  const orderWords = displayNumber === null ? 'this order' : `order #${String(displayNumber)}`;
  const creditHint =
    creditCents > fileCents
      ? `${who} has ${money(fileCents)} credit on file: no more than that can be used.`
      : creditCents > due
        ? `No more than what is due, ${money(due)}.`
        : creditCents < 1
          ? 'Type the amount of credit to use.'
          : `A manager's PIN approves ${money(creditCents)} of ${who}'s credit.${
              creditCents < due
                ? ` The rest, ${money(due - creditCents)}, is paid by Cash or Credit.`
                : ''
            }`;
  const title = displayNumber === null ? 'Payment' : `Payment · order #${String(displayNumber)}`;
  const otherCents = other === null || other === '' ? 0 : Number(other);
  const offering = balance.state === 'known' && due > 0 && result === null;
  /** The hub's answer decides; without one, a delivery's cash is the driver's (as before). */
  const hubSays = balance.state === 'known' ? balance.counterCash : undefined;
  const cashOffered = hubSays ?? !delivery;
  const sentBody = press === null || isCreditPress(press) ? undefined : press.body;
  // The customer-credit pad is on screen (the same test as the body's branch below).
  const creditPadOpen =
    result === null && offering && !choosing && creditDigits !== null && creditOffered;

  return (
    <Sheet
      open
      title={title}
      side="right"
      onClose={() => {
        // Never while a request is on its way; otherwise the order screen shows the truth.
        if (!busy) onClose();
      }}
      dismissOnBackdrop={false}
      actions={
        result !== null && remaining === null ? (
          <>
            <Button key="leave" size="lg" variant="secondary" onClick={onClose}>
              Close
            </Button>
            {balance.state === 'unknown' && (
              <Button key="ask" size="lg" onClick={readBalance}>
                Ask again
              </Button>
            )}
          </>
        ) : result !== null && remaining !== null && remaining > 0 ? (
          <>
            <Button key="leave" size="lg" variant="secondary" onClick={onClose}>
              Close, {money(remaining)} still due
            </Button>
            <Button key="next" size="lg" shortcut="Enter" onClick={next}>
              Next payment
            </Button>
          </>
        ) : result !== null ? (
          <Button key="done" size="lg" shortcut="Enter" onClick={onClose}>
            Done
          </Button>
        ) : problem?.retry === true && press !== null ? (
          <>
            <Button key="check" size="lg" variant="secondary" disabled={busy} onClick={onClose}>
              Close and check the order
            </Button>
            <Button
              key="again"
              size="lg"
              loading={busy}
              onClick={() => {
                void send(press, true);
              }}
            >
              Try again
            </Button>
          </>
        ) : (
          <>
            <Button
              key="close"
              size="lg"
              variant="secondary"
              disabled={busy || press !== null}
              onClick={onClose}
            >
              Close
            </Button>
            {creditPadOpen && (
              <Button
                key="use-credit"
                size="lg"
                variant="primary"
                disabled={!creditReady || locked}
                loading={busy && press !== null && isCreditPress(press)}
                aria-describedby={creditHintId}
                onClick={useCredit}
              >
                {`Use ${money(creditCents)}`}
              </Button>
            )}
            {balance.state === 'unknown' && (
              <Button key="ask" size="lg" onClick={readBalance}>
                Ask again
              </Button>
            )}
          </>
        )
      }
    >
      {plan !== null && result === null && (
        <p className="pos-pay-part">{`Part ${String(plan.next + 1)} of ${String(plan.shares.length)}`}</p>
      )}
      {(balance.state === 'known' || result !== null) && (
        <p className="pos-pay-amount" aria-live="polite">
          <span className="ui-sr-only">{result === null ? 'Amount due ' : 'Recorded '}</span>
          {money(result === null ? amount : result.amountCents)}
        </p>
      )}
      {plan !== null && result === null && (
        <p className="pos-pay-hint">{`Balance ${money(due)}`}</p>
      )}
      {plan === null && offering && balance.partPaid && (
        <p className="pos-pay-hint">
          Part of this order is already paid. This is what is still due.
        </p>
      )}
      {offering && last?.tender === 'CASH' && last.changeCents > 0 && (
        <p className="pos-pay-hint" role="status">
          {`Last payment: cash, change due ${money(last.changeCents)}.`}
        </p>
      )}
      {blocked !== undefined && result === null && (
        <p className="pos-banner pos-banner-warning" role="alert">
          {blocked}
        </p>
      )}
      {blocked !== undefined && result === null && onTaken !== undefined && (
        <div className="pos-pay-taken" role="group" aria-label="Payment taken now">
          <p className="pos-pay-hint">
            If you take the payment now, press what you took. This terminal keeps a reminder until
            it is recorded.
          </p>
          <div className="pos-pay-taken-buttons">
            {(['CASH', 'CREDIT'] as const).map((method) => (
              <Button
                key={method}
                variant="secondary"
                onClick={() => {
                  onTaken(method);
                  onClose();
                }}
              >
                {method === 'CASH' ? 'Cash taken' : 'Credit taken'}
              </Button>
            ))}
          </div>
        </div>
      )}
      {problem !== null && (
        <p className="pos-banner pos-banner-error" role="alert">
          {problem.text}
        </p>
      )}
      {balance.state === 'reading' && <p role="status">Asking the hub what is still due…</p>}
      {balance.state === 'unknown' && (
        <p className="pos-banner pos-banner-error" role="alert">
          {BALANCE_UNKNOWN}
        </p>
      )}
      {balance.state === 'known' && due === 0 && result === null && (
        <p className="pos-banner pos-banner-warning" role="alert">
          {NOTHING_DUE}
        </p>
      )}
      {result !== null ? (
        <div className="pos-pay-result" role="status">
          {result.tender === 'CASH' ? (
            <>
              <p className="pos-pay-change">
                Change due <strong>{money(result.changeCents)}</strong>
              </p>
              <p>
                {remaining === 0
                  ? 'Paid in cash. Recorded.'
                  : remaining === null
                    ? 'Cash payment recorded.'
                    : 'Part paid in cash. Recorded.'}
              </p>
            </>
          ) : result.tender === 'CUSTOMER_CREDIT' ? (
            <>
              <p className="pos-pay-change">
                {remaining === 0
                  ? 'Paid with customer credit. Recorded.'
                  : remaining === null
                    ? 'Customer credit payment recorded.'
                    : 'Part paid with customer credit. Recorded.'}
              </p>
              <p>{`Credit left on ${customer === undefined ? "the customer's" : `${customer.name}'s`} file: ${money(result.balanceCents)}.`}</p>
            </>
          ) : (
            <p className="pos-pay-change">
              {remaining === 0
                ? 'Paid by credit card. Recorded.'
                : remaining === null
                  ? 'Credit card payment recorded.'
                  : 'Part paid by credit card. Recorded.'}
            </p>
          )}
          {remaining === null ? null : remaining > 0 ? (
            <>
              <p className="pos-pay-still">{`Still due ${money(remaining)}`}</p>
              {plan !== null && (
                <p className="pos-pay-hint">
                  {`Next: part ${String(plan.next + 1)} of ${String(plan.shares.length)}, ${money(amount)}.`}
                </p>
              )}
            </>
          ) : (
            <p>The order is paid in full.</p>
          )}
        </div>
      ) : !offering ? null : choosing ? (
        <SplitChooser
          dueCents={due}
          // By item only while the lines still add up to the balance: the hub's balance is
          // the total of the order these lines came from (so nothing is paid yet either).
          lines={due === dueCents ? lines : undefined}
          hasPlan={plan !== null}
          onPlan={(shares) => {
            // Only a plan that adds up to the hub's balance, every share at least a cent.
            if (shares.length >= 2 && shares.every((share) => share > 0) && sum(shares) === due)
              setPlan({ shares, next: 0 });
            setChoosing(false);
            setOther(null);
          }}
          onNoSplit={() => {
            setPlan(null);
            setChoosing(false);
            setOther(null);
          }}
          onBack={() => {
            setChoosing(false);
          }}
        />
      ) : creditDigits !== null && creditOffered ? (
        <div className="pos-pay-other" role="group" aria-label="Customer credit to use">
          <p className="pos-pay-hint">{`${who} · ${money(fileCents)} on file`}</p>
          <Numpad
            value={creditDigits}
            onChange={setCreditDigits}
            maxLength={7}
            label="Credit amount keys"
            display={money(creditCents)}
            displayLabel="Customer credit to use"
            disabled={locked}
            keyboardAnywhere
          />
          {/* Always there, so the buttons under it do not move. */}
          <p
            id={creditHintId}
            className={creditReady ? 'pos-pay-hint' : 'pos-pay-hint pos-error'}
            role={creditReady ? undefined : 'alert'}
          >
            {creditHint}
          </p>
          {/* "Use $X" is in the sheet's bar below, always in view: under the pad it was
              below the fold at 1024x768. */}
          <Button
            variant="secondary"
            disabled={locked}
            onClick={() => {
              setCreditDigits(null);
              setRefocusCredit(true);
            }}
          >
            Back
          </Button>
        </div>
      ) : other !== null ? (
        <div className="pos-pay-other">
          <Numpad
            value={other}
            onChange={setOther}
            maxLength={7}
            label="Cash handed over"
            display={money(otherCents)}
            displayLabel="Cash handed over"
            disabled={locked}
            keyboardAnywhere
            enterLabel="Record cash"
            onEnter={() => {
              if (otherCents >= amount) choose('CASH', otherCents);
            }}
          />
          <p className="pos-pay-hint">
            {otherCents >= amount
              ? `Change due ${money(otherCents - amount)}`
              : `Type the cash handed over (at least ${money(amount)}).`}
          </p>
          <Button
            variant="secondary"
            disabled={locked}
            onClick={() => {
              setOther(null);
            }}
          >
            Back
          </Button>
        </div>
      ) : (
        <>
          {cashOffered && (
            <div className="pos-pay-group" role="group" aria-label="Cash handed over">
              <h3>Cash</h3>
              <div className="pos-pay-buttons">
                <Button
                  size="lg"
                  variant="primary"
                  disabled={locked}
                  loading={busy && sentBody?.tender === 'CASH' && sentBody.tenderedCents === amount}
                  onClick={() => {
                    choose('CASH', amount);
                  }}
                >
                  Exact {money(amount)}
                </Button>
                {suggestions.map((bill) => (
                  <Button
                    key={bill}
                    size="lg"
                    variant="secondary"
                    disabled={locked}
                    loading={busy && sentBody?.tender === 'CASH' && sentBody.tenderedCents === bill}
                    onClick={() => {
                      choose('CASH', bill);
                    }}
                  >
                    {money(bill)}
                  </Button>
                ))}
                <Button
                  size="lg"
                  variant="secondary"
                  disabled={locked}
                  onClick={() => {
                    setOther('');
                  }}
                >
                  Other amount
                </Button>
              </div>
            </div>
          )}
          <div className="pos-pay-group" role="group" aria-label="Credit card">
            <h3>Credit card</h3>
            <div className="pos-pay-buttons pos-pay-credit">
              <Button
                size="lg"
                variant={cashOffered ? 'secondary' : 'primary'}
                disabled={locked}
                loading={busy && sentBody?.tender === 'CREDIT'}
                onClick={() => {
                  choose('CREDIT');
                }}
              >
                Credit
              </Button>
            </div>
            <p className="pos-pay-hint">
              Charge {money(amount)} on the card terminal first, then press Credit.
              {delivery && hubSays === undefined
                ? ' Cash for a delivery is collected by the driver.'
                : ''}
            </p>
            {hubSays === false && (
              <p className="pos-pay-hint">
                This delivery has left with its driver, who collects its cash.
              </p>
            )}
          </div>
          {creditOffered && (
            <div className="pos-pay-group" role="group" aria-label="Customer credit">
              <h3>Customer credit</h3>
              <div className="pos-pay-buttons pos-pay-credit">
                <Button
                  id={creditOpenerId}
                  size="lg"
                  variant="secondary"
                  disabled={locked}
                  aria-describedby={`${creditOpenerId}-file`}
                  onClick={() => {
                    setProblem(null);
                    setCreditDigits('');
                  }}
                >
                  Customer credit
                </Button>
              </div>
              <p id={`${creditOpenerId}-file`} className="pos-pay-hint">
                {`${money(fileCents)} on file`}
              </p>
            </div>
          )}
          <div className="pos-pay-group" role="group" aria-label="Split the check">
            <div className="pos-pay-buttons pos-pay-credit">
              <Button
                variant="secondary"
                disabled={locked || due < 2}
                onClick={() => {
                  setChoosing(true);
                }}
              >
                {plan === null ? 'Split' : 'Change split'}
              </Button>
            </div>
          </div>
        </>
      )}
      {approval !== null && press !== null && isCreditPress(press) && (
        <OverrideSheet
          permission="CUSTOMER_CREDIT"
          // Recorded with the approval: the amount and the order, never the customer's name.
          what={`${money(press.credit.amountCents)} customer credit on ${orderWords}`}
          shown={`${money(press.credit.amountCents)} of ${customer === undefined ? "the customer's" : `${customer.name}'s`} credit on ${orderWords}`}
          note={approval.note}
          challenge={approval.challenge}
          onApproved={(overrideId) => {
            setApproval(null);
            // A new request for the hub: its own key, kept for every "Try again" of it.
            void sendCredit(approvedCreditPress(press, overrideId));
          }}
          onClose={() => {
            // Nothing was written (the hub only asked): the amount can be changed again.
            setApproval(null);
            setPress(null);
          }}
        />
      )}
    </Sheet>
  );
}
