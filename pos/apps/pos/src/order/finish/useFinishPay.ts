/**
 * Finish & pay (wave 17; Q-67; ADR-0014): from the Finish & pay button to the next order.
 * Extracted from OrderEntryScreen (quality review 2026-11-15, item 8) without changing what
 * the cashier sees or what the hub receives. A pure reducer holds every state the flow can
 * be in; the hook below makes the hub calls, in the same order and with the same keys.
 *
 * States (`Flow['phase']`). "Sheet" is the stage the Finish & pay sheet shows (`stageOf`).
 *
 * | Phase      | Sheet         | Meaning                                                      |
 * |------------|---------------|--------------------------------------------------------------|
 * | idle       | closed        | nothing under way, nothing owed to this flow                 |
 * | asking     | closed        | the Finish order step: type, table, time, customer, delivery |
 * | choosing   | choosing      | choosing On hold, Cash, Credit (or the hub's card reader)    |
 * | sending    | working       | Done pressed: the order is being sent (submit, then FIRE)    |
 * | card       | closed        | sent; the card sheet Done opened is up (`paid` once it paid) |
 * | balance    | working       | sent; asking the hub what is due before making the press     |
 * | recording  | working       | the press (key + body) is on its way to the hub              |
 * | approving  | approving     | customer credit: the hub asked for a manager's PIN (ADR-0019)|
 * | unrecorded | unrecorded    | sent, payment not recorded; `standing` says what Record does |
 * | parked     | closed        | an unrecorded sheet closed with its press kept; Pay reopens  |
 * | result     | result        | sent (and paid, unless `paid` is null): something to read    |
 *
 * `standing` of a payment not recorded: `fresh` (no press yet: Record asks what is due),
 * `unknown` (a press got no answer: only that same press may go again), `refused` (the hub
 * said no, or the balance was not the total shown: Record opens the pay sheet).
 *
 * Events (`FinishPayEvent`) and where they go. Any pair not listed leaves the state as it is.
 *
 * | From                  | Event               | To                                      |
 * |-----------------------|---------------------|-----------------------------------------|
 * | idle, card            | FINISH_PRESSED      | asking (step `next`)                    |
 * | asking                | STEP                | asking (that step; `customer` clears the customer picked) |
 * | asking                | CUSTOMER_PICKED     | asking (remembers whether one was attached) |
 * | asking                | CUSTOMER_CLOSED     | asking `next` + customerAsked if one was attached, else idle |
 * | asking                | DELIVERY_REVIEWED   | asking `next` + deliveryReviewed        |
 * | asking                | STEP_STOPPED        | idle                                    |
 * | asking                | SHEET_OPENED        | choosing                                |
 * | choosing              | ORDER_CHANGED       | choosing (changed; new epoch: a fresh sheet) |
 * | choosing              | DONE                | sending                                 |
 * | choosing              | CLOSE               | idle                                    |
 * | sending               | NEEDS_CUSTOMER      | asking `customer` (the hub wants one)   |
 * | sending               | NOTHING_SENT        | idle                                    |
 * | sending               | LEFT                | idle (on hold, queued, nothing to record, another sign-in) |
 * | sending               | RESULT              | result, or idle when nothing is left to read |
 * | sending               | CARD_OPENED         | card                                    |
 * | sending               | PAYMENT_DUE         | balance (Cash or Credit, hub has the order) |
 * | card                  | CARD_PAID           | card (paid)                             |
 * | card                  | CARD_CLOSED         | idle                                    |
 * | balance               | BALANCE_UNKNOWN     | unrecorded fresh (timeout or bad answer) |
 * | balance               | BALANCE_MISMATCH    | unrecorded refused                      |
 * | balance               | PRESS_MADE          | recording (new key)                     |
 * | recording (same key)  | RECORDED            | result, or idle when nothing is left to read |
 * | recording (same key)  | REFUSED             | unrecorded refused                      |
 * | recording (same key)  | DENIED              | unrecorded refused; unknown if this was a resend |
 * | recording (same key)  | UNANSWERED          | unrecorded unknown (same press kept)    |
 * | recording (same key)  | CREDIT_RECORDED     | result (paid by customer credit), or idle |
 * | recording (credit)    | APPROVAL_NEEDED     | approving (nothing written; or the approval ran out) |
 * | approving             | APPROVED            | recording (a NEW press: new key, the approval) |
 * | approving             | APPROVAL_CLOSED     | unrecorded refused (Record opens the pay sheet) |
 * | unrecorded fresh      | RECORD_AGAIN        | balance                                 |
 * | unrecorded unknown    | RECORD_AGAIN        | recording (resend: same key, same body) |
 * | unrecorded refused    | TO_PAY_SHEET        | idle (the pay sheet opens)              |
 * | unrecorded fresh/unknown | CLOSE            | parked (the ticket is refreshed)        |
 * | unrecorded refused    | CLOSE               | idle (the ticket is refreshed)          |
 * | parked                | RESUME              | unrecorded (the sheet as it was closed) |
 * | result                | CLOSE               | idle, not while FIRE is being retried   |
 * | result                | LEFT                | idle (Next order)                       |
 * | result, unrecorded    | FIRE_STARTED / FIRE_FAILED | same phase, `firing` / `fireProblem` |
 * | result, unrecorded, parked, balance, recording | FIRE_DONE | same phase, kitchen `fired` |
 *
 * Paths, in those terms. On hold: sending → LEFT (or RESULT when FIRE failed). Cash or
 * Credit: sending → PAYMENT_DUE → balance → PRESS_MADE → recording → RECORDED. Split tenders
 * (Credit for part): RECORDED with something remaining → result with the rest due, the
 * ticket refreshed, Pay for the rest. Pay on an already sent order is the pay sheet, not this
 * flow, except that Pay first RESUMEs a parked press. "Not up to date" (useOrderRefresh):
 * FINISH_PRESSED and a new Pay are refused while the ticket is stale; a parked press may
 * always be resent. Timeout: UNANSWERED, then RECORD_AGAIN sends that same press. Closing
 * half way: before Done nothing was sent; after it CLOSE keeps an unanswered press (parked)
 * and refreshes the ticket. No drawer or receipt is driven from here: the hub's tender
 * record does that; this flow only shows the change to give.
 */
import { useEffect, useRef, useState } from 'react';
import { useToast } from '@cassidys/ui';
import {
  ApiError,
  describeError,
  fireOrder,
  getOrderTenders,
  type RecordedCustomerCreditResult,
  type RecordedTenderResult,
} from '../../api';
import { staffToken } from '../../api/session';
import type { LocalOrder } from '../../outbox/types';
import { isConfirmed, localFromSnapshot } from '../../sync/localOrder';
import type { OrderClient, SendResult } from '../../sync/orderClient';
import { money } from '../menuView';
import { refreshBeforePaying } from '../useOrderRefresh';
import { CUSTOMER_REFUSALS, nextFinishStep, type FinishStep } from './finishStep';
import { resultGoesOn, type FinishChoice, type FinishStage, type Kitchen } from './FinishPaySheet';
import { snapshotOrderLabel } from '../../board/orderName';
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
} from './tenderPress';

export type CashOrCredit = Extract<FinishChoice, { method: 'CASH' | 'CREDIT' }>;
/** A choice recorded as a payment after the send: Cash, Credit, or customer credit (ADR-0019). */
export type PaidChoice = Extract<FinishChoice, { method: 'CASH' | 'CREDIT' | 'CUSTOMER_CREDIT' }>;
export type ChoosingStage = Extract<FinishStage, { kind: 'choosing' }>;
export type ResultStage = Extract<FinishStage, { kind: 'result' }>;
export type UnrecordedStage = Extract<FinishStage, { kind: 'unrecorded' }>;
export type ApprovingStage = Extract<FinishStage, { kind: 'approving' }>;
export type Confirmed = ChoosingStage['confirmed'];

/** The Finish order step in progress (before the Finish & pay sheet): how far it has gone. */
export interface FinishAsking {
  /** `next`: work out the next step on the next render, once the order on screen is current. */
  step: FinishStep | 'next';
  deliveryReviewed: boolean;
  customerAsked: boolean;
  /** The customer sheet in this step attached someone (it closes itself after). */
  customerSelected: boolean;
}

/** An order Done has sent, whose Cash or Credit is still to be recorded. */
export interface Payment {
  choice: PaidChoice;
  /** The hub's total the cashier last confirmed on the sheet: the payment is for exactly that. */
  shownTotal: number | null;
  /** What the send did in the kitchen (fired, scheduled, or not fired). */
  kitchen: Kitchen;
}

/** Where a payment not recorded stands: what Record payment does next. */
export type Standing =
  /** No press yet (or the hub did not say what is due): Record payment asks what is due. */
  | { kind: 'fresh' }
  /** This press was sent and got no answer: it may be recorded. Only it may go again. */
  | { kind: 'unknown'; press: AnyPress }
  /** The hub said no (or the balance did not match): nothing recorded; the pay sheet. */
  | { kind: 'refused' };

export type Flow =
  | { phase: 'idle' }
  | { phase: 'asking'; asking: FinishAsking }
  | { phase: 'choosing'; stage: ChoosingStage }
  | { phase: 'sending'; choice: FinishChoice; shownTotal: number | null }
  | { phase: 'card'; paid: boolean }
  | { phase: 'balance'; payment: Payment; sentOrder: LocalOrder }
  | {
      phase: 'recording';
      payment: Payment;
      press: AnyPress;
      /** This press got no answer before: a sign-in that ends now leaves it unknown. */
      resend: boolean;
      sentOrder: LocalOrder;
    }
  /**
   * ADR-0019: the hub asked for a manager's PIN for this payment by customer credit; nothing
   * is written. The approved request will be a new press with a key of its own.
   */
  | {
      phase: 'approving';
      payment: Payment;
      press: CreditPress;
      stage: ApprovingStage;
      sentOrder: LocalOrder;
    }
  | {
      phase: 'unrecorded';
      payment: Payment;
      standing: Standing;
      stage: UnrecordedStage;
      sentOrder: LocalOrder;
    }
  | {
      phase: 'parked';
      payment: Payment;
      standing: Exclude<Standing, { kind: 'refused' }>;
      /** The sheet as it was closed: Pay reopens exactly this. */
      stage: UnrecordedStage;
      sentOrder: LocalOrder;
    }
  /** `sentOrder`: the order as Done's send (or the FIRE retry) left it. */
  | { phase: 'result'; stage: ResultStage; sentOrder: LocalOrder };

export interface FinishPayState {
  /** Bumped when the order changed under an open sheet: the sheet is drawn afresh. */
  epoch: number;
  flow: Flow;
}

export type FinishPayEvent =
  | { type: 'FINISH_PRESSED' }
  | { type: 'STEP'; step: FinishStep | 'next' }
  | { type: 'CUSTOMER_PICKED'; selected: boolean }
  | { type: 'CUSTOMER_CLOSED' }
  | { type: 'DELIVERY_REVIEWED' }
  | { type: 'STEP_STOPPED' }
  | { type: 'SHEET_OPENED'; confirmed: Confirmed }
  | { type: 'ORDER_CHANGED'; confirmed: Confirmed }
  | { type: 'DONE'; choice: FinishChoice }
  | { type: 'NEEDS_CUSTOMER' }
  | { type: 'NOTHING_SENT' }
  | { type: 'LEFT' }
  | { type: 'RESULT'; stage: ResultStage; sentOrder: LocalOrder }
  | { type: 'CARD_OPENED' }
  | { type: 'CARD_PAID' }
  | { type: 'CARD_CLOSED' }
  | { type: 'PAYMENT_DUE'; payment: Payment; sentOrder: LocalOrder }
  | { type: 'BALANCE_UNKNOWN' }
  | { type: 'BALANCE_MISMATCH'; dueCents: number }
  | { type: 'PRESS_MADE'; press: AnyPress }
  | { type: 'RECORDED'; key: string; saved: RecordedTenderResult }
  | { type: 'CREDIT_RECORDED'; key: string; saved: RecordedCustomerCreditResult }
  | { type: 'APPROVAL_NEEDED'; key: string; challenge: string | undefined; note?: string }
  | { type: 'APPROVED'; press: CreditPress }
  | { type: 'APPROVAL_CLOSED' }
  | { type: 'REFUSED'; key: string; error: ApiError }
  | { type: 'DENIED'; key: string; error: ApiError }
  | { type: 'UNANSWERED'; key: string }
  | { type: 'RECORD_AGAIN' }
  | { type: 'TO_PAY_SHEET' }
  | { type: 'CLOSE' }
  | { type: 'RESUME' }
  | { type: 'FIRE_STARTED' }
  | { type: 'FIRE_DONE'; order: LocalOrder }
  | { type: 'FIRE_FAILED'; problem: string };

export const FINISH_PAY_START: FinishPayState = { epoch: 0, flow: { phase: 'idle' } };

const WORKING: FinishStage = { kind: 'working' };

/** The hub's total and revision on screen: what the cashier is choosing a payment for. */
export function confirmedOf(order: LocalOrder): Confirmed {
  return {
    totalCents:
      isConfirmed(order) && order.snapshot?.quote.ok === true
        ? order.snapshot.quote.totalCents
        : null,
    revision: order.snapshot?.revision ?? null,
  };
}

/**
 * Card payments are offered for a sent, open order the hub has priced and that is not yet
 * fully paid. The hub decides the amount; the terminal only decides whether to show the
 * button. With changes still in this terminal's outbox the sheet can resume or cancel an
 * open card payment but not start one (the hub would refuse the stale revision).
 */
export function payable(order: LocalOrder): boolean {
  const snapshot = order.snapshot;
  return (
    snapshot !== undefined &&
    snapshot.quote.ok &&
    snapshot.fulfillmentStatus !== 'DRAFT' &&
    snapshot.fulfillmentStatus !== 'COMPLETED' &&
    snapshot.fulfillmentStatus !== 'CANCELLED' &&
    (snapshot.paymentStatus === 'UNPAID' || snapshot.paymentStatus === 'PARTIALLY_PAID')
  );
}

/** When a scheduled order is for, as the ticket shows it. */
function scheduledWhen(order: LocalOrder): string {
  const at = order.fulfillment.scheduledAt;
  if (at === undefined) return 'later';
  const timeZone = order.snapshot?.promise?.timeZone;
  return new Date(at).toLocaleString('en-US', {
    ...(timeZone === undefined ? {} : { timeZone }),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** What a send did in the kitchen. */
export function kitchenOf(result: SendResult): Kitchen {
  if (result.fireError !== undefined)
    return { state: 'notFired', reason: describeError(result.fireError) };
  if (result.order.fulfillment.scheduledAt !== undefined)
    return { state: 'scheduled', at: scheduledWhen(result.order) };
  return { state: 'fired' };
}

/** The first words of a "payment not recorded" message, by what the send did. */
function sentWords(kitchen: Kitchen): string {
  return kitchen.state === 'fired'
    ? 'Sent to the kitchen'
    : kitchen.state === 'scheduled'
      ? `Scheduled for ${kitchen.at}`
      : 'Saved, but not in the kitchen yet';
}

const recordUnknown = (kitchen: Kitchen) =>
  `${sentWords(kitchen)}, but the payment is not recorded yet: the hub did not answer. Press Record payment: it sends the same record again and cannot record it twice.`;
const balanceUnknown = (kitchen: Kitchen) =>
  `${sentWords(kitchen)}, but the payment is not recorded yet: the hub did not say what is due. Press Record payment to ask again.`;

/** What is still due after a recorded payment (a hub from before splits sends none). */
export function remainingOf(saved: RecordedTenderResult): number {
  return (saved as Partial<typeof saved>).remainingCents ?? 0;
}

/** A result with nothing left to read or do: on to the next order at once. */
function resultLeaves(stage: ResultStage): boolean {
  return resultGoesOn(stage) && !(stage.paid === 'CASH' && stage.changeCents > 0);
}

/** What the Finish & pay sheet shows for this state; null while it is closed. */
export function stageOf(flow: Flow): FinishStage | null {
  switch (flow.phase) {
    case 'choosing':
    case 'unrecorded':
    case 'result':
    case 'approving':
      return flow.stage;
    case 'sending':
    case 'balance':
    case 'recording':
      return WORKING;
    default:
      return null;
  }
}

/**
 * Closing the sheet now re-reads the order from the hub (sent already: a payment may have
 * been recorded meanwhile; a read that fails marks the ticket "Not up to date").
 */
export function closeRefreshes(flow: Flow): boolean {
  const stage = stageOf(flow);
  return (
    stage !== null &&
    stage.kind !== 'choosing' &&
    stage.kind !== 'working' &&
    stage.kind !== 'approving'
  );
}

/** The order as the send (or the FIRE retry) left it, while the flow has one. */
export function sentOrderOf(flow: Flow): LocalOrder | null {
  return 'sentOrder' in flow ? flow.sentOrder : null;
}

/** The FIRE retry's mark on a result or unrecorded sheet (any earlier problem goes). */
function refire<S extends ResultStage | UnrecordedStage>(
  stage: S,
  change: Partial<{ firing: boolean; fireProblem: string; fired: boolean }>,
): S {
  const { fireProblem: _old, ...rest } = stage;
  return {
    ...rest,
    firing: change.firing ?? false,
    ...(change.fireProblem === undefined ? {} : { fireProblem: change.fireProblem }),
    ...(change.fired === true ? { kitchen: { state: 'fired' } as const } : {}),
  } as S;
}

const unrecorded = (kitchen: Kitchen, message: string, canRecord: boolean): UnrecordedStage => ({
  kind: 'unrecorded',
  message,
  kitchen,
  canRecord,
});

function withFlow(state: FinishPayState, flow: Flow): FinishPayState {
  return { ...state, flow };
}

/** The flow after a result: it stays up while there is something to read, else it is done. */
function afterResult(state: FinishPayState, stage: ResultStage, sentOrder: LocalOrder) {
  return withFlow(
    state,
    resultLeaves(stage) ? { phase: 'idle' } : { phase: 'result', stage, sentOrder },
  );
}

/** Pure: the next state of the flow. A pair the table does not list returns `state` itself. */
export function finishPayReducer(state: FinishPayState, event: FinishPayEvent): FinishPayState {
  const flow = state.flow;
  switch (event.type) {
    case 'FINISH_PRESSED':
      // A parked press is kept: in practice the order is sent then, so Finish is not offered.
      if (flow.phase !== 'idle' && flow.phase !== 'card') return state;
      return withFlow(state, {
        phase: 'asking',
        asking: {
          step: 'next',
          deliveryReviewed: false,
          customerAsked: false,
          customerSelected: false,
        },
      });

    case 'STEP':
      if (flow.phase !== 'asking') return state;
      return withFlow(state, {
        phase: 'asking',
        asking: {
          ...flow.asking,
          step: event.step,
          // Every way into the customer sheet starts with no one attached by it.
          ...(event.step === 'customer' ? { customerSelected: false } : {}),
        },
      });

    case 'CUSTOMER_PICKED':
      if (flow.phase !== 'asking') return state;
      return withFlow(state, {
        phase: 'asking',
        asking: { ...flow.asking, customerSelected: event.selected },
      });

    case 'CUSTOMER_CLOSED':
      if (flow.phase !== 'asking') return state;
      if (!flow.asking.customerSelected) return withFlow(state, { phase: 'idle' });
      return withFlow(state, {
        phase: 'asking',
        asking: { ...flow.asking, step: 'next', customerAsked: true },
      });

    case 'DELIVERY_REVIEWED':
      if (flow.phase !== 'asking') return state;
      return withFlow(state, {
        phase: 'asking',
        asking: { ...flow.asking, step: 'next', deliveryReviewed: true },
      });

    case 'STEP_STOPPED':
      return flow.phase === 'asking' ? withFlow(state, { phase: 'idle' }) : state;

    case 'SHEET_OPENED':
      if (flow.phase !== 'asking') return state;
      return withFlow(state, {
        phase: 'choosing',
        stage: { kind: 'choosing', confirmed: event.confirmed },
      });

    case 'ORDER_CHANGED':
      if (flow.phase !== 'choosing') return state;
      return {
        epoch: state.epoch + 1,
        flow: {
          phase: 'choosing',
          stage: { kind: 'choosing', confirmed: event.confirmed, changed: true },
        },
      };

    case 'DONE':
      if (flow.phase !== 'choosing') return state;
      return withFlow(state, {
        phase: 'sending',
        choice: event.choice,
        shownTotal: flow.stage.confirmed.totalCents,
      });

    case 'NEEDS_CUSTOMER':
      if (flow.phase !== 'sending') return state;
      return withFlow(state, {
        phase: 'asking',
        asking: {
          step: 'customer',
          deliveryReviewed: false,
          customerAsked: false,
          customerSelected: false,
        },
      });

    case 'NOTHING_SENT':
      return flow.phase === 'sending' ? withFlow(state, { phase: 'idle' }) : state;

    case 'LEFT':
      return flow.phase === 'sending' || flow.phase === 'result'
        ? withFlow(state, { phase: 'idle' })
        : state;

    case 'RESULT':
      if (flow.phase !== 'sending') return state;
      return afterResult(state, event.stage, event.sentOrder);

    case 'CARD_OPENED':
      return flow.phase === 'sending' ? withFlow(state, { phase: 'card', paid: false }) : state;

    case 'CARD_PAID':
      return flow.phase === 'card' && !flow.paid
        ? withFlow(state, { phase: 'card', paid: true })
        : state;

    case 'CARD_CLOSED':
      return flow.phase === 'card' ? withFlow(state, { phase: 'idle' }) : state;

    case 'PAYMENT_DUE':
      if (flow.phase !== 'sending') return state;
      return withFlow(state, {
        phase: 'balance',
        payment: event.payment,
        sentOrder: event.sentOrder,
      });

    case 'BALANCE_UNKNOWN':
      if (flow.phase !== 'balance') return state;
      return withFlow(state, {
        phase: 'unrecorded',
        payment: flow.payment,
        standing: { kind: 'fresh' },
        stage: unrecorded(flow.payment.kitchen, balanceUnknown(flow.payment.kitchen), true),
        sentOrder: flow.sentOrder,
      });

    case 'BALANCE_MISMATCH': {
      if (flow.phase !== 'balance') return state;
      const { kitchen, shownTotal } = flow.payment;
      return withFlow(state, {
        phase: 'unrecorded',
        payment: flow.payment,
        standing: { kind: 'refused' },
        stage: unrecorded(
          kitchen,
          `${sentWords(kitchen)}. The payment is not recorded: the hub says ${money(event.dueCents)} is due, not the ${shownTotal === null ? 'total' : money(shownTotal)} shown. Press Record payment to see what is due.`,
          true,
        ),
        sentOrder: flow.sentOrder,
      });
    }

    case 'PRESS_MADE':
      if (flow.phase !== 'balance') return state;
      return withFlow(state, {
        phase: 'recording',
        payment: flow.payment,
        press: event.press,
        resend: false,
        sentOrder: flow.sentOrder,
      });

    case 'RECORDED': {
      if (flow.phase !== 'recording' || flow.press.key !== event.key) return state;
      const saved = event.saved;
      return afterResult(
        state,
        {
          kind: 'result',
          paid: saved.tender,
          changeCents: saved.tender === 'CASH' ? saved.changeCents : 0,
          remainingCents: remainingOf(saved),
          kitchen: flow.payment.kitchen,
        },
        flow.sentOrder,
      );
    }

    case 'CREDIT_RECORDED': {
      if (flow.phase !== 'recording' || flow.press.key !== event.key) return state;
      return afterResult(
        state,
        {
          kind: 'result',
          paid: 'CUSTOMER_CREDIT',
          changeCents: 0,
          remainingCents: event.saved.remainingCents,
          kitchen: flow.payment.kitchen,
        },
        flow.sentOrder,
      );
    }

    case 'APPROVAL_NEEDED': {
      if (flow.phase !== 'recording' || flow.press.key !== event.key || !isCreditPress(flow.press))
        return state;
      const press = withChallenge(flow.press, event.challenge);
      return withFlow(state, {
        phase: 'approving',
        payment: flow.payment,
        press,
        stage: {
          kind: 'approving',
          amountCents: press.credit.amountCents,
          challenge: event.challenge,
          ...(event.note === undefined ? {} : { note: event.note }),
        },
        sentOrder: flow.sentOrder,
      });
    }

    case 'APPROVED':
      if (flow.phase !== 'approving') return state;
      return withFlow(state, {
        phase: 'recording',
        payment: flow.payment,
        press: event.press,
        resend: false,
        sentOrder: flow.sentOrder,
      });

    case 'APPROVAL_CLOSED': {
      if (flow.phase !== 'approving') return state;
      const kitchen = flow.payment.kitchen;
      // Nothing was written: the order is paid from the pay sheet (Record payment).
      return withFlow(state, {
        phase: 'unrecorded',
        payment: flow.payment,
        standing: { kind: 'refused' },
        stage: unrecorded(
          kitchen,
          `${sentWords(kitchen)}. The customer credit is not used: no manager approved it. Press Record payment to pay the order.`,
          true,
        ),
        sentOrder: flow.sentOrder,
      });
    }

    case 'REFUSED': {
      if (flow.phase !== 'recording' || flow.press.key !== event.key) return state;
      const kitchen = flow.payment.kitchen;
      const closed = event.error.code === 'TENDER_ORDER_UNAVAILABLE';
      const text = paymentRefusalText(event.error, flow.sentOrder.snapshot?.customer?.name);
      return withFlow(state, {
        phase: 'unrecorded',
        payment: flow.payment,
        standing: { kind: 'refused' },
        // Already paid or closed: nothing to record, so no Record payment either.
        stage: unrecorded(
          kitchen,
          `${sentWords(kitchen)}. The payment is not recorded: ${text}${closed ? '' : ' Press Record payment to see what is due.'}`,
          !closed,
        ),
        sentOrder: flow.sentOrder,
      });
    }

    case 'DENIED': {
      if (flow.phase !== 'recording' || flow.press.key !== event.key) return state;
      const kitchen = flow.payment.kitchen;
      if (!flow.resend)
        // Signed out or not allowed: this press recorded nothing. Pay (with the hub's
        // balance) records it once someone who may is signed in.
        return withFlow(state, {
          phase: 'unrecorded',
          payment: flow.payment,
          standing: { kind: 'refused' },
          stage: unrecorded(kitchen, `${sentWords(kitchen)}. ${deniedText(event.error)}`, false),
          sentOrder: flow.sentOrder,
        });
      // A sign-in that ended after a press with no answer: the record may exist.
      return withFlow(state, {
        phase: 'unrecorded',
        payment: flow.payment,
        standing: { kind: 'unknown', press: flow.press },
        stage: unrecorded(kitchen, `${deniedText(event.error)} ${recordUnknown(kitchen)}`, true),
        sentOrder: flow.sentOrder,
      });
    }

    case 'UNANSWERED':
      if (flow.phase !== 'recording' || flow.press.key !== event.key) return state;
      // No answer: the record may exist. Only this same press can go again.
      return withFlow(state, {
        phase: 'unrecorded',
        payment: flow.payment,
        standing: { kind: 'unknown', press: flow.press },
        stage: unrecorded(flow.payment.kitchen, recordUnknown(flow.payment.kitchen), true),
        sentOrder: flow.sentOrder,
      });

    case 'RECORD_AGAIN':
      if (flow.phase !== 'unrecorded') return state;
      if (flow.standing.kind === 'fresh')
        return withFlow(state, {
          phase: 'balance',
          payment: flow.payment,
          sentOrder: flow.sentOrder,
        });
      if (flow.standing.kind === 'unknown')
        return withFlow(state, {
          phase: 'recording',
          payment: flow.payment,
          press: flow.standing.press,
          resend: true,
          sentOrder: flow.sentOrder,
        });
      return state;

    case 'TO_PAY_SHEET':
      return flow.phase === 'unrecorded' && flow.standing.kind === 'refused'
        ? withFlow(state, { phase: 'idle' })
        : state;

    case 'CLOSE':
      switch (flow.phase) {
        case 'choosing':
          return withFlow(state, { phase: 'idle' });
        case 'result':
          return flow.stage.firing === true ? state : withFlow(state, { phase: 'idle' });
        case 'unrecorded':
          // A payment with no answer keeps its press: Pay reopens this sheet to send it again.
          if (flow.standing.kind === 'refused') return withFlow(state, { phase: 'idle' });
          return withFlow(state, {
            phase: 'parked',
            payment: flow.payment,
            standing: flow.standing,
            stage: flow.stage,
            sentOrder: flow.sentOrder,
          });
        default:
          return state;
      }

    case 'RESUME':
      if (flow.phase !== 'parked') return state;
      return withFlow(state, {
        phase: 'unrecorded',
        payment: flow.payment,
        standing: flow.standing,
        stage: flow.stage,
        sentOrder: flow.sentOrder,
      });

    case 'FIRE_STARTED':
      if (flow.phase === 'result')
        return withFlow(state, { ...flow, stage: refire(flow.stage, { firing: true }) });
      if (flow.phase === 'unrecorded')
        return withFlow(state, { ...flow, stage: refire(flow.stage, { firing: true }) });
      return state;

    case 'FIRE_FAILED':
      if (flow.phase === 'result')
        return withFlow(state, {
          ...flow,
          stage: refire(flow.stage, { fireProblem: event.problem }),
        });
      if (flow.phase === 'unrecorded' || flow.phase === 'parked')
        return withFlow(state, {
          ...flow,
          stage: refire(flow.stage, { fireProblem: event.problem }),
        });
      return state;

    case 'FIRE_DONE': {
      const fired: Kitchen = { state: 'fired' };
      switch (flow.phase) {
        case 'result':
          return withFlow(state, {
            ...flow,
            stage: refire(flow.stage, { fired: true }),
            sentOrder: event.order,
          });
        case 'unrecorded':
          return withFlow(state, {
            ...flow,
            payment: { ...flow.payment, kitchen: fired },
            stage: refire(flow.stage, { fired: true }),
            sentOrder: event.order,
          });
        case 'parked':
          // The sheet was closed while "Send to kitchen again" was still running. Its answer
          // must reach the kept sheet too, or Pay would reopen it with every button off for
          // good (found by the reducer tests in wave 25; the press could never be resent).
          return withFlow(state, {
            ...flow,
            payment: { ...flow.payment, kitchen: fired },
            stage: refire(flow.stage, { fired: true }),
            sentOrder: event.order,
          });
        case 'balance':
        case 'recording':
        case 'approving':
          return withFlow(state, {
            ...flow,
            payment: { ...flow.payment, kitchen: fired },
            sentOrder: event.order,
          });
        default:
          return state;
      }
    }
  }
}

export interface FinishPayOptions {
  order: LocalOrder;
  client: OrderClient;
  /** Lines on the ticket: nothing is sent without one. */
  lineCount: number;
  /** The order on screen is past DRAFT. */
  sent: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  /** Finish & pay may be pressed (lines, priced, or a delivery still to be fixed). */
  canFinish: boolean;
  /** The ticket is marked "Not up to date" (useOrderRefresh). */
  stale: boolean;
  typeChosen: boolean;
  /** The customer and delivery sheets can open (only whether it is set is read). */
  hasCustomerAccess: boolean;
  /** The screen is still mounted (the screen's own flag). */
  mounted: { readonly current: boolean };
  refresh: (target?: LocalOrder) => Promise<void>;
  onOrderChanged: (order: LocalOrder) => void;
  onSent: (order: LocalOrder, queued: boolean) => void;
  /** Open the hub's card sheet for an order Done just sent. */
  openCard: (revision: number) => void;
  /** Open the pay sheet (after a refusal, Record payment goes there). */
  openPay: (revision: number) => void;
  /**
   * R-76: Cash or Credit was chosen at Done and nothing could be recorded: the send only
   * queued (the hub is away), or someone else was signed in by the time it answered. The
   * money is taken; the terminal keeps a reminder (a toast used to be all there was).
   * `amountCents` is what was entered against the hub's total on the sheet: that total for
   * Cash (the change went back), the amount charged for Credit.
   */
  onPaymentTaken?:
    ((taken: { method: 'CASH' | 'CREDIT'; amountCents: number | null }) => void) | undefined;
  /** ADR-0019: a payment by customer credit was recorded: the ticket's credit note is read again. */
  onCreditUsed?: (() => void) | undefined;
}

export interface FinishPay {
  /** The Finish order step in progress, or null. */
  finish: FinishAsking | null;
  /** What the Finish & pay sheet shows; null while it is closed. */
  stage: FinishStage | null;
  epoch: number;
  /** The Finish & pay button. */
  request: () => void;
  /** A Finish order step chosen on a sheet (`next`: work the next one out). */
  toStep: (step: FinishStep | 'next') => void;
  stop: () => void;
  customerPicked: (selected: boolean) => void;
  customerClosed: () => void;
  deliveryReviewed: () => void;
  /** Done on the sheet. */
  done: (choice: FinishChoice) => void;
  /** ADR-0019: the manager approved the payment by customer credit on the PIN sheet. */
  approved: (overrideId: string) => void;
  /** ADR-0019: the PIN sheet was closed without an approval. */
  approvalClosed: () => void;
  recordAgain: () => void;
  sendToKitchen: () => void;
  next: () => void;
  close: () => void;
  /** Pay pressed: reopens a parked press if there is one (and says whether it did). */
  resume: () => boolean;
  cardPaid: () => void;
  /** The card sheet Done opened was closed: says whether it saw the payment go through. */
  cardClosed: () => boolean;
}

/**
 * The side effects of Finish & pay. Every hub call, toast and callback is the one the order
 * screen made before this was extracted, in the same order; the state is the reducer's.
 */
export function useFinishPay(options: FinishPayOptions): FinishPay {
  const {
    order,
    client,
    lineCount,
    sent,
    busy,
    setBusy,
    canFinish,
    stale,
    typeChosen,
    hasCustomerAccess,
    mounted,
    refresh,
    onOrderChanged,
    onSent,
    openCard,
    openPay,
    onPaymentTaken,
    onCreditUsed,
  } = options;
  const toast = useToast();
  const tenders = useTenderPress();
  const [state, setState] = useState<FinishPayState>(FINISH_PAY_START);
  /**
   * The flow as of the last event. It must be a ref: after each hub call Done and Record
   * payment check the flow again (did the cashier move on, is this press still the one?)
   * before React has rendered, and a second Done or Enter in the same moment must find the
   * first one already under way. It replaces the screen's five loose refs.
   */
  const live = useRef(state);
  const dispatch = (event: FinishPayEvent): FinishPayState => {
    const next = finishPayReducer(live.current, event);
    if (next !== live.current) {
      live.current = next;
      setState(next);
    }
    return next;
  };

  /**
   * Send to the kitchen: submit, then FIRE (when the hub queues the kitchen tickets);
   * scheduled orders skip FIRE; both calls queue when the hub is away. Says how it went and
   * hands back the result, or undefined when nothing was sent (the order stays as it was).
   */
  const send = async (): Promise<SendResult | undefined> => {
    if (busy || sent || lineCount === 0 || order.snapshot?.quote.ok === false) return undefined;
    setBusy(true);
    try {
      const result = await client.send(order);
      if (result.fireError !== undefined) {
        toast.show({
          kind: 'warning',
          title: 'Accepted, but not fired to the kitchen',
          message: describeError(result.fireError),
        });
      }
      if (result.queued) {
        toast.show({
          kind: 'warning',
          title: 'Saved on this terminal, not yet sent to the kitchen',
          message: 'The hub is not answering. The order goes out the moment it is back.',
        });
      } else if (result.fireError === undefined) {
        // Worded by what happened: in the kitchen now, or scheduled for later.
        const number = `Order ${snapshotOrderLabel(result.order.snapshot)}`;
        const kitchen = kitchenOf(result);
        toast.show({
          kind: 'success',
          title:
            kitchen.state === 'scheduled'
              ? `${number} scheduled for ${kitchen.at}; the kitchen gets it then`
              : `${number} sent to the kitchen`,
        });
      }
      return result;
    } catch (error) {
      setBusy(false);
      // The hub wants a customer with a phone (Q-67): ask for one, then Finish & pay again.
      if (
        error instanceof ApiError &&
        CUSTOMER_REFUSALS.has(error.code) &&
        hasCustomerAccess &&
        mounted.current
      ) {
        toast.show({ kind: 'warning', title: 'Add the customer', message: describeError(error) });
        dispatch({ type: 'NEEDS_CUSTOMER' });
        return undefined;
      }
      toast.show({
        kind: 'error',
        title: 'Could not send the order',
        message: describeError(error),
      });
      return undefined;
    }
  };

  /** Back to the next order, as a plain send always did. */
  const leaveSent = (sentOrder: LocalOrder, queued: boolean) => {
    dispatch({ type: 'LEFT' });
    onSent(sentOrder, queued);
  };

  /** Sent, and something to read or do on the sheet; or nothing: on to the next order. */
  const showResult = (sentOrder: LocalOrder, stage: ResultStage) => {
    if (dispatch({ type: 'RESULT', stage, sentOrder }).flow.phase === 'idle')
      onSent(sentOrder, false);
  };

  /**
   * Record the Cash or Credit chosen at Finish & pay, for an order Done has sent. The
   * balance and revision come from the hub (as on the pay sheet); the payment is recorded
   * only for exactly the total the cashier saw. After an unknown answer the same press goes
   * again (same key, same record), so it can never be recorded twice; the order is never
   * sent again from here.
   */
  /**
   * ADR-0019: one request of a payment by customer credit. Its first answer is that a
   * manager's PIN is needed (nothing written): the PIN sheet opens and the approved request
   * goes as a new press with a key of its own. A lost reply leaves only that same press.
   */
  const recordCredit = async (press: CreditPress) => {
    const outcome = await tenders.recordCredit(press);
    if (outcome.kind === 'busy' || !mounted.current) return;
    const now = live.current.flow;
    if (now.phase !== 'recording' || now.press.key !== press.key) return;
    const sentOrder = now.sentOrder;
    const key = press.key;
    switch (outcome.kind) {
      case 'recorded':
        onCreditUsed?.();
        // Part of it by credit: the order stays here, sent, with Pay for the rest.
        if (outcome.saved.remainingCents > 0) void refresh(sentOrder);
        if (dispatch({ type: 'CREDIT_RECORDED', key, saved: outcome.saved }).flow.phase === 'idle')
          onSent(sentOrder, false);
        return;
      case 'approval':
        dispatch({ type: 'APPROVAL_NEEDED', key, challenge: outcome.challenge });
        return;
      case 'refused':
        // The approval ran out before it was used: nothing written; the PIN once more.
        if (outcome.error.code === 'TENDER_APPROVAL_SPENT' && press.credit.overrideId !== undefined)
          dispatch({
            type: 'APPROVAL_NEEDED',
            key,
            challenge: press.challenge,
            note: CREDIT_APPROVAL_SPENT,
          });
        else dispatch({ type: 'REFUSED', key, error: outcome.error });
        return;
      case 'denied':
        dispatch({ type: 'DENIED', key, error: outcome.error });
        return;
      default:
        dispatch({ type: 'UNANSWERED', key });
    }
  };

  /** ADR-0019: the manager's approval: a NEW request with a key of its own (THE KEY RULE). */
  const approveCredit = (overrideId: string) => {
    const flow = live.current.flow;
    if (flow.phase !== 'approving' || tenders.sending()) return;
    dispatch({ type: 'APPROVED', press: approvedCreditPress(flow.press, overrideId) });
    void recordAfterSend();
  };

  const recordAfterSend = async () => {
    let flow = live.current.flow;
    if (
      (flow.phase !== 'balance' && flow.phase !== 'recording' && flow.phase !== 'unrecorded') ||
      tenders.sending()
    )
      return;
    if (flow.phase === 'unrecorded') flow = dispatch({ type: 'RECORD_AGAIN' }).flow;
    if (flow.phase === 'balance') {
      let due: number;
      let revision: number;
      try {
        const list = await getOrderTenders(order.id);
        const read = list as Partial<typeof list>;
        if (
          !Number.isSafeInteger(read.dueCents) ||
          !Number.isSafeInteger(read.orderRevision) ||
          list.dueCents < 0 ||
          list.orderRevision <= 0
        )
          throw new Error('no balance');
        due = list.dueCents;
        revision = list.orderRevision;
      } catch {
        if (mounted.current) dispatch({ type: 'BALANCE_UNKNOWN' });
        return;
      }
      const now = live.current.flow;
      if (!mounted.current || now.phase !== 'balance') return;
      const { choice, shownTotal } = now.payment;
      // Only for exactly the total the cashier last confirmed (and charged on the terminal).
      if (shownTotal === null || due !== shownTotal) {
        dispatch({ type: 'BALANCE_MISMATCH', dueCents: due });
        return;
      }
      const press: AnyPress =
        choice.method === 'CUSTOMER_CREDIT'
          ? // ADR-0019: the first request, without an approval; dueCents always sent.
            newCreditPress({
              orderId: order.id,
              expectedRevision: revision,
              amountCents: choice.amountCents,
              dueCents: due,
            })
          : newTenderPress(
              choice.method === 'CASH'
                ? {
                    orderId: order.id,
                    expectedRevision: revision,
                    tender: 'CASH',
                    amountCents: due,
                    tenderedCents: choice.tenderedCents,
                    dueCents: due,
                  }
                : {
                    orderId: order.id,
                    expectedRevision: revision,
                    tender: 'CREDIT',
                    amountCents: choice.amountCents,
                    dueCents: due,
                  },
            );
      flow = dispatch({ type: 'PRESS_MADE', press }).flow;
    }
    if (flow.phase !== 'recording') return;
    const sentPress = flow.press;
    if (isCreditPress(sentPress)) {
      await recordCredit(sentPress);
      return;
    }
    const press = sentPress;
    const outcome = await tenders.record(press);
    if (outcome.kind === 'busy' || !mounted.current) return;
    const now = live.current.flow;
    if (now.phase !== 'recording' || now.press.key !== press.key) return;
    const sentOrder = now.sentOrder;
    const key = press.key;
    if (outcome.kind === 'recorded') {
      // Part of it on the card: the order stays here, sent, with Pay for the rest.
      if (remainingOf(outcome.saved) > 0) void refresh(sentOrder);
      if (dispatch({ type: 'RECORDED', key, saved: outcome.saved }).flow.phase === 'idle')
        onSent(sentOrder, false);
      return;
    }
    if (outcome.kind === 'refused') dispatch({ type: 'REFUSED', key, error: outcome.error });
    else if (outcome.kind === 'denied') dispatch({ type: 'DENIED', key, error: outcome.error });
    else dispatch({ type: 'UNANSWERED', key });
  };

  /** The order changed under an open sheet: clear the choice and show the new order. */
  const orderChangedUnderSheet = () => {
    dispatch({ type: 'ORDER_CHANGED', confirmed: confirmedOf(order) });
  };

  /**
   * Done on Finish & pay: send the order (submit and FIRE, so the kitchen tickets print
   * now), then record Cash or Credit, or open the card reader; On hold sends it unpaid.
   */
  const finishAndPay = async (choice: FinishChoice) => {
    // One Done at a time, whatever was tapped or typed twice: the first leaves `choosing`.
    const at = live.current.flow;
    if (at.phase !== 'choosing') return;
    // The order changed under the sheet since the cashier chose: clear it and ask again.
    const now = confirmedOf(order);
    if (
      now.totalCents !== at.stage.confirmed.totalCents ||
      now.revision !== at.stage.confirmed.revision
    ) {
      orderChangedUnderSheet();
      return;
    }
    const shownTotal = at.stage.confirmed.totalCents;
    const sessionAtStart = staffToken();
    dispatch({ type: 'DONE', choice });
    const result = await send();
    if (result === undefined) {
      // Nothing was sent: back to the order exactly as it was (or on to the customer).
      if (mounted.current) dispatch({ type: 'NOTHING_SENT' });
      return;
    }
    /** R-76: Cash for the hub's total shown (the change went back); Credit for what was charged. */
    const noteTaken = (taken: CashOrCredit) => {
      onPaymentTaken?.({
        method: taken.method,
        amountCents: taken.method === 'CREDIT' ? taken.amountCents : shownTotal,
      });
    };
    const here = mounted.current && staffToken() === sessionAtStart;
    if (!here) {
      if (choice.method !== 'HOLD')
        toast.show({
          kind: 'warning',
          title: 'Payment NOT recorded',
          message:
            'Someone else is signed in on this terminal now. Record the payment from Orders (F9).',
        });
      // R-76: the money was taken all the same, whoever is signed in now.
      if (choice.method === 'CASH' || choice.method === 'CREDIT') noteTaken(choice);
      leaveSent(result.order, result.queued);
      return;
    }
    const kitchen = kitchenOf(result);
    if (kitchen.state === 'notFired' && !result.queued) {
      // Saved but not in the kitchen: the screen shows it as sent, the sheet says so.
      setBusy(false);
      onOrderChanged(result.order);
    }
    const unpaid: ResultStage = {
      kind: 'result',
      paid: null,
      changeCents: 0,
      remainingCents: 0,
      kitchen,
    };
    if (choice.method === 'HOLD') {
      if (kitchen.state === 'notFired' && !result.queued) showResult(result.order, unpaid);
      else leaveSent(result.order, result.queued);
      return;
    }
    const revision = result.order.snapshot?.revision;
    const status = result.order.snapshot?.paymentStatus;
    const nothingDue = status === 'PAID' || status === 'COMPED';
    if (choice.method === 'CARD') {
      if (
        !result.queued &&
        result.fireError === undefined &&
        payable(result.order) &&
        revision !== undefined
      ) {
        // Fired to the kitchen and still owed: take the card now.
        setBusy(false);
        onOrderChanged(result.order);
        dispatch({ type: 'CARD_OPENED' });
        openCard(revision);
        return;
      }
      toast.show({
        kind: 'warning',
        title: 'Card payment not started',
        message: result.queued
          ? 'Take cash, or open the order and pay by card once its changes reach the hub.'
          : nothingDue
            ? 'Nothing is left to pay on this order.'
            : 'Open the order from Orders (F9) to take the card payment.',
      });
      if (kitchen.state === 'notFired' && !result.queued) showResult(result.order, unpaid);
      else leaveSent(result.order, result.queued);
      return;
    }
    if (result.queued || !payable(result.order) || revision === undefined) {
      // The hub does not have the order yet (or nothing is owed): as the pay sheet does,
      // nothing is recorded; the payment is recorded from Orders once the hub has it.
      // ADR-0019: customer credit is never queued and never noted for later.
      const credit = choice.method === 'CUSTOMER_CREDIT';
      toast.show({
        kind: 'warning',
        title: credit ? 'Customer credit not used' : 'Payment not recorded yet',
        message: result.queued
          ? credit
            ? 'The order has not reached the hub, so the credit cannot be used now. Take the payment by Cash or Credit, or use the credit from Orders (F9) once the order is there.'
            : 'Take the payment. Record it from Orders (F9) once the order has reached the hub.'
          : nothingDue
            ? 'Nothing is left to pay on this order.'
            : 'Open the order from Orders (F9) to record the payment.',
      });
      // R-76: the toast goes; the terminal keeps saying so until a person removes it.
      if (result.queued && choice.method !== 'CUSTOMER_CREDIT') noteTaken(choice);
      if (kitchen.state === 'notFired' && !result.queued) showResult(result.order, unpaid);
      else leaveSent(result.order, result.queued);
      return;
    }
    // Sent: the screen shows it as sent from here, whatever the payment does. A FIRE that
    // failed does not stop the payment (the customer has paid); the sheet then stays up
    // saying the kitchen does not have the order, with Send to kitchen again.
    setBusy(false);
    onOrderChanged(result.order);
    dispatch({
      type: 'PAYMENT_DUE',
      payment: { choice, shownTotal, kitchen },
      sentOrder: result.order,
    });
    await recordAfterSend();
  };

  /** Leaving a sheet that says the kitchen does not have the order: say it once more. */
  const warnNotFired = (stage: FinishStage | null) => {
    if (
      stage !== null &&
      (stage.kind === 'result' || stage.kind === 'unrecorded') &&
      stage.kitchen.state === 'notFired'
    )
      toast.show({
        kind: 'warning',
        title: 'The kitchen does not have this order yet',
        message: 'Send it from Orders (F9) with Fire to kitchen.',
      });
  };

  /** Record payment, after the send: the same press again, or the pay sheet after a refusal. */
  const recordAgain = () => {
    const flow = live.current.flow;
    if (flow.phase === 'unrecorded' && flow.standing.kind === 'refused') {
      warnNotFired(flow.stage);
      dispatch({ type: 'TO_PAY_SHEET' });
      const revision = order.snapshot?.revision;
      if (revision !== undefined) openPay(revision);
      return;
    }
    void recordAfterSend();
  };

  /**
   * X, Escape, the backdrop on Finish & pay. Before Done the order is exactly as it was.
   * After a final result it goes on to the next order, as Next order does.
   */
  const closeFinishPay = () => {
    const flow = live.current.flow;
    const stage = stageOf(flow);
    if (stage === null || stage.kind === 'working' || stage.kind === 'approving') return;
    if (stage.kind === 'result' && stage.firing === true) return;
    if (resultGoesOn(stage)) {
      leaveSent(sentOrderOf(flow) ?? order, false);
      return;
    }
    const after = closeRefreshes(flow);
    warnNotFired(stage);
    dispatch({ type: 'CLOSE' });
    if (after) void refresh(order);
  };

  /** Accepted but not fired: FIRE again, and only FIRE (never the submit, never a payment). */
  const sendToKitchenAgain = async () => {
    const flow = live.current.flow;
    const stage = stageOf(flow);
    if (
      stage === null ||
      (stage.kind !== 'result' && stage.kind !== 'unrecorded') ||
      stage.kitchen.state !== 'notFired' ||
      stage.firing === true
    )
      return;
    dispatch({ type: 'FIRE_STARTED' });
    try {
      const latest = await client.reload(sentOrderOf(live.current.flow) ?? order);
      const revision = latest.snapshot?.revision;
      if (revision === undefined) throw new Error('The hub did not send the order.');
      const fired = localFromSnapshot(await fireOrder(order.id, revision), latest);
      if (!mounted.current) return;
      onOrderChanged(fired);
      dispatch({ type: 'FIRE_DONE', order: fired });
      toast.show({
        kind: 'success',
        title: `Order ${snapshotOrderLabel(fired.snapshot)} sent to the kitchen`,
      });
    } catch (error) {
      if (mounted.current) dispatch({ type: 'FIRE_FAILED', problem: describeError(error) });
    }
  };

  // Another terminal, the live feed or the outbox replaced the order while the cashier was
  // choosing: the chosen method and amount were for another total.
  const shownNow = confirmedOf(order);
  useEffect(() => {
    const flow = state.flow;
    if (flow.phase !== 'choosing') return;
    if (
      shownNow.totalCents !== flow.stage.confirmed.totalCents ||
      shownNow.revision !== flow.stage.confirmed.revision
    )
      orderChangedUnderSheet();
  });

  /**
   * Finish & pay (wave 17; Q-67): first the Finish order step asks what is missing (the
   * type, then the customer or the delivery details); then the Finish & pay sheet opens.
   * Nothing is sent before its Done.
   */
  const requestFinish = () => {
    const phase = live.current.flow.phase;
    if (!canFinish || (phase !== 'idle' && phase !== 'card')) return;
    // A payment taken against an old balance is the one mistake this mark exists to stop.
    if (stale) {
      toast.show({
        kind: 'warning',
        title: 'Refresh the ticket first',
        message: refreshBeforePaying('Finish & pay'),
        id: 'pos-ticket-stale',
      });
      return;
    }
    dispatch({ type: 'FINISH_PRESSED' });
  };
  // Worked out after each render, so the step sees the order the hub just answered with.
  useEffect(() => {
    const flow = state.flow;
    if (flow.phase !== 'asking' || flow.asking.step !== 'next' || busy) return;
    if (sent) {
      dispatch({ type: 'STEP_STOPPED' });
      return;
    }
    const { deliveryReviewed, customerAsked } = flow.asking;
    const step = nextFinishStep(order, { typeChosen, deliveryReviewed, customerAsked });
    // Without customer access the sheets cannot open: the hub decides, and says why.
    if (step === 'go' || ((step === 'customer' || step === 'delivery') && !hasCustomerAccess)) {
      // Everything it needs is asked: the order and how it is paid. Nothing is sent yet.
      dispatch({ type: 'SHEET_OPENED', confirmed: confirmedOf(order) });
      return;
    }
    dispatch({ type: 'STEP', step });
  });

  return {
    finish: state.flow.phase === 'asking' ? state.flow.asking : null,
    stage: stageOf(state.flow),
    epoch: state.epoch,
    request: requestFinish,
    toStep: (step) => {
      dispatch({ type: 'STEP', step });
    },
    stop: () => {
      dispatch({ type: 'STEP_STOPPED' });
    },
    customerPicked: (selected) => {
      dispatch({ type: 'CUSTOMER_PICKED', selected });
    },
    customerClosed: () => {
      dispatch({ type: 'CUSTOMER_CLOSED' });
    },
    deliveryReviewed: () => {
      dispatch({ type: 'DELIVERY_REVIEWED' });
    },
    done: (choice) => {
      void finishAndPay(choice);
    },
    approved: approveCredit,
    approvalClosed: () => {
      dispatch({ type: 'APPROVAL_CLOSED' });
    },
    recordAgain,
    sendToKitchen: () => {
      void sendToKitchenAgain();
    },
    next: () => {
      // Once: the second Enter of a double press finds nothing left to do.
      const flow = live.current.flow;
      if (flow.phase === 'result' && resultGoesOn(flow.stage)) leaveSent(flow.sentOrder, false);
    },
    close: closeFinishPay,
    resume: () => {
      // A Finish & pay payment that got no answer: back to it, so its same press goes again.
      if (live.current.flow.phase !== 'parked') return false;
      dispatch({ type: 'RESUME' });
      return true;
    },
    cardPaid: () => {
      dispatch({ type: 'CARD_PAID' });
    },
    cardClosed: () => {
      const flow = live.current.flow;
      if (flow.phase !== 'card') return false;
      dispatch({ type: 'CARD_CLOSED' });
      return flow.paid;
    },
  };
}
