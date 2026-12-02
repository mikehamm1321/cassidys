import { describe, expect, it } from 'vitest';
import type { RecordedTenderResult } from '@cassidys/contracts';
import { ApiError } from '../src/api';
import type { LocalOrder } from '../src/outbox/types';
import type { Kitchen } from '../src/order/finish/FinishPaySheet';
import type { TenderPress } from '../src/order/finish/tenderPress';
import {
  closeRefreshes,
  FINISH_PAY_START,
  finishPayReducer,
  stageOf,
  type FinishPayEvent,
  type FinishPayState,
  type Flow,
  type Payment,
  type ResultStage,
  type UnrecordedStage,
} from '../src/order/finish/useFinishPay';

/**
 * The Finish & pay flow as a table (quality review 2026-11-15, item 8). These describe the
 * behaviour the order screen had before the reducer was extracted; the screen tests
 * (finish-pay, hub-timeouts, ticket-stale, pay-split...) still drive the whole thing.
 */

const order = (id: string) => ({ id }) as unknown as LocalOrder;
const SENT = order('sent');
const FIRED_ORDER = order('fired');
const press = (key: string): TenderPress => ({
  key,
  body: {
    orderId: 'ord',
    expectedRevision: 3,
    tender: 'CASH',
    amountCents: 1000,
    tenderedCents: 2000,
    dueCents: 1000,
  },
});
const K1 = press('k1');
const K2 = press('k2');
const NOT_FIRED: Kitchen = { state: 'notFired', reason: 'Printer queue down' };
const FIRED: Kitchen = { state: 'fired' };
const payment = (kitchen: Kitchen = NOT_FIRED): Payment => ({
  choice: { method: 'CASH', tenderedCents: 2000 },
  shownTotal: 1000,
  kitchen,
});
const unrecordedStage = (canRecord = true): UnrecordedStage => ({
  kind: 'unrecorded',
  message: 'not recorded',
  kitchen: NOT_FIRED,
  canRecord,
});
const resultStage = (extra: Partial<ResultStage> = {}): ResultStage => ({
  kind: 'result',
  paid: null,
  changeCents: 0,
  remainingCents: 0,
  kitchen: NOT_FIRED,
  ...extra,
});
const saved = (extra: Record<string, unknown>) =>
  ({
    tender: 'CASH',
    changeCents: 0,
    remainingCents: 0,
    ...extra,
  }) as unknown as RecordedTenderResult;
const conflict = new ApiError(409, 'TENDER_CONFLICT', 'moved');
const unavailable = new ApiError(409, 'TENDER_ORDER_UNAVAILABLE', 'closed');
const signedOut = new ApiError(401, 'UNAUTHENTICATED', 'signed out');

const at = (flow: Flow): FinishPayState => ({ epoch: 0, flow });
const asking = (customerSelected: boolean, step: 'next' | 'customer' = 'customer') =>
  at({
    phase: 'asking',
    asking: { step, deliveryReviewed: false, customerAsked: false, customerSelected },
  });

/** One state per row of the state table (and each `standing`). */
const STATES: Record<string, FinishPayState> = {
  idle: FINISH_PAY_START,
  'asking:selected': asking(true),
  'asking:unselected': asking(false, 'next'),
  choosing: at({
    phase: 'choosing',
    stage: { kind: 'choosing', confirmed: { totalCents: 1000, revision: 2 } },
  }),
  sending: at({
    phase: 'sending',
    choice: { method: 'CASH', tenderedCents: 2000 },
    shownTotal: 1000,
  }),
  'card:unpaid': at({ phase: 'card', paid: false }),
  'card:paid': at({ phase: 'card', paid: true }),
  balance: at({ phase: 'balance', payment: payment(), sentOrder: SENT }),
  // In the kitchen: a full Cash record with no change then goes straight on.
  'recording:first': at({
    phase: 'recording',
    payment: payment(FIRED),
    press: K1,
    resend: false,
    sentOrder: SENT,
  }),
  'recording:resend': at({
    phase: 'recording',
    payment: payment(FIRED),
    press: K1,
    resend: true,
    sentOrder: SENT,
  }),
  'unrecorded:fresh': at({
    phase: 'unrecorded',
    payment: payment(),
    standing: { kind: 'fresh' },
    stage: unrecordedStage(),
    sentOrder: SENT,
  }),
  'unrecorded:unknown': at({
    phase: 'unrecorded',
    payment: payment(),
    standing: { kind: 'unknown', press: K1 },
    stage: unrecordedStage(),
    sentOrder: SENT,
  }),
  'unrecorded:refused': at({
    phase: 'unrecorded',
    payment: payment(),
    standing: { kind: 'refused' },
    stage: unrecordedStage(),
    sentOrder: SENT,
  }),
  'parked:fresh': at({
    phase: 'parked',
    payment: payment(),
    standing: { kind: 'fresh' },
    stage: unrecordedStage(),
    sentOrder: SENT,
  }),
  'parked:unknown': at({
    phase: 'parked',
    payment: payment(),
    standing: { kind: 'unknown', press: K1 },
    stage: unrecordedStage(),
    sentOrder: SENT,
  }),
  result: at({ phase: 'result', stage: resultStage(), sentOrder: SENT }),
  'result:firing': at({ phase: 'result', stage: resultStage({ firing: true }), sentOrder: SENT }),
};

/** One event per row of the event table (variants where the answer depends on the payload). */
const EVENTS: Record<string, FinishPayEvent> = {
  FINISH_PRESSED: { type: 'FINISH_PRESSED' },
  'STEP:type': { type: 'STEP', step: 'type' },
  'STEP:customer': { type: 'STEP', step: 'customer' },
  'STEP:next': { type: 'STEP', step: 'next' },
  'CUSTOMER_PICKED:yes': { type: 'CUSTOMER_PICKED', selected: true },
  'CUSTOMER_PICKED:no': { type: 'CUSTOMER_PICKED', selected: false },
  CUSTOMER_CLOSED: { type: 'CUSTOMER_CLOSED' },
  DELIVERY_REVIEWED: { type: 'DELIVERY_REVIEWED' },
  STEP_STOPPED: { type: 'STEP_STOPPED' },
  SHEET_OPENED: { type: 'SHEET_OPENED', confirmed: { totalCents: 1000, revision: 2 } },
  ORDER_CHANGED: { type: 'ORDER_CHANGED', confirmed: { totalCents: 1200, revision: 3 } },
  DONE: { type: 'DONE', choice: { method: 'CASH', tenderedCents: 2000 } },
  NEEDS_CUSTOMER: { type: 'NEEDS_CUSTOMER' },
  NOTHING_SENT: { type: 'NOTHING_SENT' },
  LEFT: { type: 'LEFT' },
  'RESULT:stays': { type: 'RESULT', stage: resultStage(), sentOrder: SENT },
  'RESULT:leaves': { type: 'RESULT', stage: resultStage({ kitchen: FIRED }), sentOrder: SENT },
  CARD_OPENED: { type: 'CARD_OPENED' },
  CARD_PAID: { type: 'CARD_PAID' },
  CARD_CLOSED: { type: 'CARD_CLOSED' },
  PAYMENT_DUE: { type: 'PAYMENT_DUE', payment: payment(), sentOrder: SENT },
  BALANCE_UNKNOWN: { type: 'BALANCE_UNKNOWN' },
  BALANCE_MISMATCH: { type: 'BALANCE_MISMATCH', dueCents: 1200 },
  'PRESS_MADE:k1': { type: 'PRESS_MADE', press: K1 },
  'PRESS_MADE:k2': { type: 'PRESS_MADE', press: K2 },
  'RECORDED:k1': { type: 'RECORDED', key: 'k1', saved: saved({ changeCents: 0 }) },
  'RECORDED:k1:change': { type: 'RECORDED', key: 'k1', saved: saved({ changeCents: 500 }) },
  'RECORDED:k2': { type: 'RECORDED', key: 'k2', saved: saved({ changeCents: 0 }) },
  'REFUSED:k1': { type: 'REFUSED', key: 'k1', error: conflict },
  'REFUSED:k1:closed': { type: 'REFUSED', key: 'k1', error: unavailable },
  'REFUSED:k2': { type: 'REFUSED', key: 'k2', error: conflict },
  'DENIED:k1': { type: 'DENIED', key: 'k1', error: signedOut },
  'DENIED:k2': { type: 'DENIED', key: 'k2', error: signedOut },
  'UNANSWERED:k1': { type: 'UNANSWERED', key: 'k1' },
  'UNANSWERED:k2': { type: 'UNANSWERED', key: 'k2' },
  RECORD_AGAIN: { type: 'RECORD_AGAIN' },
  TO_PAY_SHEET: { type: 'TO_PAY_SHEET' },
  CLOSE: { type: 'CLOSE' },
  RESUME: { type: 'RESUME' },
  FIRE_STARTED: { type: 'FIRE_STARTED' },
  FIRE_DONE: { type: 'FIRE_DONE', order: FIRED_ORDER },
  FIRE_FAILED: { type: 'FIRE_FAILED', problem: 'Still refused' },
};

/** The state's row name in the table. */
function keyOf(state: FinishPayState): string {
  const flow = state.flow;
  switch (flow.phase) {
    case 'asking':
      return flow.asking.customerSelected ? 'asking:selected' : 'asking:unselected';
    case 'card':
      return flow.paid ? 'card:paid' : 'card:unpaid';
    case 'recording':
      return flow.resend ? 'recording:resend' : 'recording:first';
    case 'unrecorded':
    case 'parked':
      return `${flow.phase}:${flow.standing.kind}`;
    case 'result':
      return flow.stage.firing === true ? 'result:firing' : 'result';
    default:
      return flow.phase;
  }
}

const ASKING = ['asking:selected', 'asking:unselected'];
const RECORDING = ['recording:first', 'recording:resend'];
const UNRECORDED = ['unrecorded:fresh', 'unrecorded:unknown', 'unrecorded:refused'];
const PARKED = ['parked:fresh', 'parked:unknown'];
const RESULTS = ['result', 'result:firing'];

/**
 * The event table of useFinishPay.ts as data: [from states, events, to]. `to` is a row
 * name; `same` means the same row (the state changed inside it). Every pair not listed must
 * hand back the very same state object.
 */
const TABLE: [string[], string[], string | ((from: string) => string)][] = [
  [['idle', 'card:unpaid', 'card:paid'], ['FINISH_PRESSED'], 'asking:unselected'],
  [ASKING, ['STEP:type', 'STEP:next'], 'same'],
  [ASKING, ['STEP:customer'], 'asking:unselected'],
  [ASKING, ['CUSTOMER_PICKED:yes'], 'asking:selected'],
  [ASKING, ['CUSTOMER_PICKED:no'], 'asking:unselected'],
  [['asking:selected'], ['CUSTOMER_CLOSED'], 'asking:selected'],
  [['asking:unselected'], ['CUSTOMER_CLOSED'], 'idle'],
  [ASKING, ['DELIVERY_REVIEWED'], 'same'],
  [ASKING, ['STEP_STOPPED'], 'idle'],
  [ASKING, ['SHEET_OPENED'], 'choosing'],
  [['choosing'], ['ORDER_CHANGED'], 'choosing'],
  [['choosing'], ['DONE'], 'sending'],
  [['choosing'], ['CLOSE'], 'idle'],
  [['sending'], ['NEEDS_CUSTOMER'], 'asking:unselected'],
  [['sending'], ['NOTHING_SENT', 'LEFT', 'RESULT:leaves'], 'idle'],
  [['sending'], ['RESULT:stays'], 'result'],
  [['sending'], ['CARD_OPENED'], 'card:unpaid'],
  [['sending'], ['PAYMENT_DUE'], 'balance'],
  [['card:unpaid'], ['CARD_PAID'], 'card:paid'],
  [['card:unpaid', 'card:paid'], ['CARD_CLOSED'], 'idle'],
  [['balance'], ['BALANCE_UNKNOWN'], 'unrecorded:fresh'],
  [['balance'], ['BALANCE_MISMATCH'], 'unrecorded:refused'],
  [['balance'], ['PRESS_MADE:k1', 'PRESS_MADE:k2'], 'recording:first'],
  [RECORDING, ['RECORDED:k1'], 'idle'],
  [RECORDING, ['RECORDED:k1:change'], 'result'],
  [RECORDING, ['REFUSED:k1', 'REFUSED:k1:closed'], 'unrecorded:refused'],
  [['recording:first'], ['DENIED:k1'], 'unrecorded:refused'],
  [['recording:resend'], ['DENIED:k1'], 'unrecorded:unknown'],
  [RECORDING, ['UNANSWERED:k1'], 'unrecorded:unknown'],
  [['unrecorded:fresh'], ['RECORD_AGAIN'], 'balance'],
  [['unrecorded:unknown'], ['RECORD_AGAIN'], 'recording:resend'],
  [['unrecorded:refused'], ['TO_PAY_SHEET', 'CLOSE'], 'idle'],
  [['unrecorded:fresh'], ['CLOSE'], 'parked:fresh'],
  [['unrecorded:unknown'], ['CLOSE'], 'parked:unknown'],
  [['parked:fresh'], ['RESUME'], 'unrecorded:fresh'],
  [['parked:unknown'], ['RESUME'], 'unrecorded:unknown'],
  [['result'], ['CLOSE'], 'idle'],
  [RESULTS, ['LEFT'], 'idle'],
  [
    [...RESULTS, ...UNRECORDED],
    ['FIRE_STARTED'],
    (from) => (from === 'result' ? 'result:firing' : from),
  ],
  [
    // Parked too: the answer to a kitchen resend must reach a sheet that was closed meanwhile.
    [...RESULTS, ...UNRECORDED, ...PARKED],
    ['FIRE_FAILED'],
    (from) => (from === 'result:firing' ? 'result' : from),
  ],
  [
    ['balance', ...RECORDING, ...UNRECORDED, ...PARKED, ...RESULTS],
    ['FIRE_DONE'],
    (from) => (from === 'result:firing' ? 'result' : from),
  ],
];

function expected(from: string, event: string): string | undefined {
  for (const [froms, events, to] of TABLE) {
    if (!froms.includes(from) || !events.includes(event)) continue;
    if (typeof to === 'function') return to(from);
    return to === 'same' ? from : to;
  }
  return undefined;
}

describe('finishPayReducer: every state and event of the table', () => {
  const pairs = Object.keys(STATES).flatMap((from) =>
    Object.keys(EVENTS).map(
      (event) => [from, event, expected(from, event) ?? 'unchanged'] as const,
    ),
  );
  it.each(pairs)('%s + %s → %s', (from, event, to) => {
    const state = STATES[from]!;
    const next = finishPayReducer(state, EVENTS[event]!);
    if (to === 'unchanged') expect(next).toBe(state);
    else expect(keyOf(next)).toBe(to);
  });
});

describe('finishPayReducer: what each transition carries', () => {
  const step = (from: string, event: string) => finishPayReducer(STATES[from]!, EVENTS[event]!);

  it('a fresh Finish order step asks the next step with nothing reviewed yet', () => {
    expect(step('idle', 'FINISH_PRESSED').flow).toEqual({
      phase: 'asking',
      asking: {
        step: 'next',
        deliveryReviewed: false,
        customerAsked: false,
        customerSelected: false,
      },
    });
  });

  it('closing the customer sheet after attaching someone goes on, marked as asked', () => {
    const next = step('asking:selected', 'CUSTOMER_CLOSED').flow;
    expect(next.phase === 'asking' && next.asking).toMatchObject({
      step: 'next',
      customerAsked: true,
    });
  });

  it('the delivery step goes on, marked as reviewed', () => {
    const next = step('asking:unselected', 'DELIVERY_REVIEWED').flow;
    expect(next.phase === 'asking' && next.asking).toMatchObject({
      step: 'next',
      deliveryReviewed: true,
    });
  });

  it('the order changing under the sheet draws it afresh (new epoch) with the new total', () => {
    const next = step('choosing', 'ORDER_CHANGED');
    expect(next.epoch).toBe(1);
    expect(stageOf(next.flow)).toEqual({
      kind: 'choosing',
      confirmed: { totalCents: 1200, revision: 3 },
      changed: true,
    });
  });

  it('Done keeps the total the cashier saw', () => {
    expect(step('choosing', 'DONE').flow).toMatchObject({ phase: 'sending', shownTotal: 1000 });
  });

  it('the hub asking for a customer opens the customer step afresh', () => {
    expect(step('sending', 'NEEDS_CUSTOMER').flow).toEqual({
      phase: 'asking',
      asking: {
        step: 'customer',
        deliveryReviewed: false,
        customerAsked: false,
        customerSelected: false,
      },
    });
  });

  it('sheet stages: working while sending, asking the balance and recording', () => {
    for (const name of ['sending', 'balance', ...RECORDING])
      expect(stageOf(STATES[name]!.flow)).toEqual({ kind: 'working' });
    for (const name of ['idle', ...ASKING, 'card:unpaid', ...PARKED])
      expect(stageOf(STATES[name]!.flow)).toBeNull();
  });

  it('no answer to the balance: Record payment asks again, in the same words as before', () => {
    expect(stageOf(step('balance', 'BALANCE_UNKNOWN').flow)).toEqual({
      kind: 'unrecorded',
      message:
        'Saved, but not in the kitchen yet, but the payment is not recorded yet: the hub did not say what is due. Press Record payment to ask again.',
      kitchen: NOT_FIRED,
      canRecord: true,
    });
  });

  it('a balance that is not the total shown records nothing', () => {
    const balance = at({ phase: 'balance', payment: payment(FIRED), sentOrder: SENT });
    expect(stageOf(finishPayReducer(balance, EVENTS['BALANCE_MISMATCH']!).flow)).toMatchObject({
      message:
        'Sent to the kitchen. The payment is not recorded: the hub says $12.00 is due, not the $10.00 shown. Press Record payment to see what is due.',
      canRecord: true,
    });
  });

  it('no answer to the press: the same press is kept and Record payment says it cannot record twice', () => {
    const next = step('recording:first', 'UNANSWERED:k1').flow;
    expect(next).toMatchObject({ phase: 'unrecorded', standing: { kind: 'unknown', press: K1 } });
    expect(stageOf(next)).toMatchObject({
      message:
        'Sent to the kitchen, but the payment is not recorded yet: the hub did not answer. Press Record payment: it sends the same record again and cannot record it twice.',
      canRecord: true,
    });
  });

  it('a refusal for an order already paid or closed offers no Record payment', () => {
    expect(stageOf(step('recording:first', 'REFUSED:k1:closed').flow)).toMatchObject({
      canRecord: false,
    });
    expect(stageOf(step('recording:first', 'REFUSED:k1').flow)).toMatchObject({ canRecord: true });
  });

  it('signed out on a first press: nothing recorded, no Record payment; on a resend: still unknown', () => {
    expect(stageOf(step('recording:first', 'DENIED:k1').flow)).toMatchObject({
      message:
        'Sent to the kitchen. Not recorded: your sign-in ended. Sign in again, then record the payment with Pay.',
      canRecord: false,
    });
    const resend = step('recording:resend', 'DENIED:k1').flow;
    expect(resend).toMatchObject({ standing: { kind: 'unknown', press: K1 } });
    expect(stageOf(resend)).toMatchObject({ canRecord: true });
  });

  it('a recorded payment with change to give, or with some still due, stays up', () => {
    expect(stageOf(step('recording:first', 'RECORDED:k1:change').flow)).toEqual({
      kind: 'result',
      paid: 'CASH',
      changeCents: 500,
      remainingCents: 0,
      kitchen: FIRED,
    });
    const split = at({
      phase: 'recording',
      payment: payment(FIRED),
      press: K1,
      resend: false,
      sentOrder: SENT,
    });
    const part = finishPayReducer(split, {
      type: 'RECORDED',
      key: 'k1',
      saved: saved({ tender: 'CREDIT', remainingCents: 400 }),
    });
    expect(stageOf(part.flow)).toMatchObject({
      paid: 'CREDIT',
      changeCents: 0,
      remainingCents: 400,
    });
  });

  it('a recorded payment with nothing left to read goes on to the next order', () => {
    const fired = at({
      phase: 'recording',
      payment: payment(FIRED),
      press: K1,
      resend: false,
      sentOrder: SENT,
    });
    expect(finishPayReducer(fired, EVENTS['RECORDED:k1']!).flow).toEqual({ phase: 'idle' });
  });

  it('the FIRE retry marks the sheet and, once it worked, says the kitchen has it', () => {
    const firing = step('unrecorded:unknown', 'FIRE_STARTED');
    expect(stageOf(firing.flow)).toMatchObject({ firing: true });
    const failed = finishPayReducer(firing, EVENTS['FIRE_FAILED']!);
    expect(stageOf(failed.flow)).toMatchObject({ firing: false, fireProblem: 'Still refused' });
    const again = finishPayReducer(failed, EVENTS['FIRE_STARTED']!);
    expect(stageOf(again.flow)).not.toHaveProperty('fireProblem');
    const done = finishPayReducer(again, EVENTS['FIRE_DONE']!);
    expect(stageOf(done.flow)).toMatchObject({ firing: false, kitchen: FIRED });
    expect(done.flow).toMatchObject({ payment: { kitchen: FIRED }, sentOrder: FIRED_ORDER });
  });

  it('closing re-reads the order only once Done has sent it', () => {
    expect(closeRefreshes(STATES['choosing']!.flow)).toBe(false);
    for (const name of [...UNRECORDED, ...RESULTS])
      expect(closeRefreshes(STATES[name]!.flow)).toBe(true);
    for (const name of ['idle', 'sending', 'balance', ...RECORDING, ...PARKED])
      expect(closeRefreshes(STATES[name]!.flow)).toBe(false);
  });
});

// ---- Properties over every state reachable from idle ----

/** The press a state holds, and whether it was sent without an answer. */
function pressOf(flow: Flow): { key: string; unanswered: boolean } | undefined {
  if (flow.phase === 'recording') return { key: flow.press.key, unanswered: flow.resend };
  if ((flow.phase === 'unrecorded' || flow.phase === 'parked') && flow.standing.kind === 'unknown')
    return { key: flow.standing.press.key, unanswered: true };
  return undefined;
}

const ALPHABET = Object.values(EVENTS);

/** Breadth first from idle over the event alphabet: every state within `depth` events. */
function reachable(depth: number): FinishPayState[] {
  const seen = new Map<string, FinishPayState>([
    [JSON.stringify(FINISH_PAY_START), FINISH_PAY_START],
  ]);
  let frontier = [FINISH_PAY_START];
  for (let i = 0; i < depth; i++) {
    const nextFrontier: FinishPayState[] = [];
    for (const state of frontier)
      for (const event of ALPHABET) {
        const next = finishPayReducer(state, event);
        // The epoch only keys the sheet: leave it out so the search stays finite.
        const id = JSON.stringify(next.flow);
        if (seen.has(id)) continue;
        seen.set(id, next);
        nextFrontier.push(next);
      }
    frontier = nextFrontier;
  }
  return [...seen.values()];
}

describe('finishPayReducer: properties of every reachable state', () => {
  const states = reachable(12);

  it('reaches every phase and standing of the table', () => {
    const names = new Set(states.map(keyOf));
    for (const name of Object.keys(STATES)) expect(names, name).toContain(name);
  });

  it('a press is recorded at most once: after RECORDED its key is gone, and only RECORDED of that key counts', () => {
    for (const state of states)
      for (const event of ALPHABET) {
        if (event.type !== 'RECORDED') continue;
        const next = finishPayReducer(state, event);
        if (next === state) continue;
        expect(state.flow.phase).toBe('recording');
        expect(pressOf(state.flow)?.key).toBe(event.key);
        expect(pressOf(next.flow)).toBeUndefined();
        // And nothing can record it again from there.
        for (const after of ALPHABET)
          if (after.type === 'RECORDED' && after.key === event.key)
            expect(finishPayReducer(next, after)).toBe(next);
      }
  });

  it('a press is never swapped for another: it is kept, recorded, or refused by the hub', () => {
    for (const state of states) {
      const held = pressOf(state.flow);
      if (held === undefined) continue;
      for (const event of ALPHABET) {
        const next = finishPayReducer(state, event);
        if (next === state) continue;
        const now = pressOf(next.flow);
        if (now !== undefined) {
          expect(now.key).toBe(held.key);
          continue;
        }
        // Gone: the hub answered that press (recorded, said no, or turned the sign-in away).
        expect(['RECORDED', 'REFUSED', 'DENIED']).toContain(event.type);
        expect('key' in event && event.key).toBe(held.key);
        if (event.type === 'DENIED') expect(held.unanswered).toBe(false);
      }
    }
  });

  it('after "unknown" only the same press goes again, or the cashier gives up and the ticket is re-read', () => {
    for (const state of states) {
      const flow = state.flow;
      if (
        (flow.phase !== 'unrecorded' && flow.phase !== 'parked') ||
        flow.standing.kind !== 'unknown'
      )
        continue;
      const key = flow.standing.press.key;
      for (const event of ALPHABET) {
        const next = finishPayReducer(state, event);
        if (next === state) continue;
        switch (event.type) {
          case 'RECORD_AGAIN':
            expect(next.flow).toMatchObject({ phase: 'recording', resend: true, press: { key } });
            break;
          case 'CLOSE':
            expect(next.flow).toMatchObject({
              phase: 'parked',
              standing: { kind: 'unknown', press: { key } },
            });
            expect(closeRefreshes(flow)).toBe(true);
            break;
          case 'RESUME':
            expect(next.flow).toMatchObject({
              phase: 'unrecorded',
              standing: { kind: 'unknown', press: { key } },
            });
            break;
          default:
            // The FIRE retry only: same phase, same press.
            expect(event.type.startsWith('FIRE_')).toBe(true);
            expect(next.flow.phase).toBe(flow.phase);
            expect(pressOf(next.flow)?.key).toBe(key);
        }
      }
    }
  });

  it('closing the sheet never loses a press that was sent and got no answer', () => {
    for (const state of states) {
      const held = pressOf(state.flow);
      if (held === undefined) continue;
      const closed = finishPayReducer(state, { type: 'CLOSE' });
      expect(pressOf(closed.flow)?.key).toBe(held.key);
      // Parked, only Pay (RESUME) brings it back; nothing else drops it.
      if (closed.flow.phase === 'parked')
        for (const event of ALPHABET) {
          const next = finishPayReducer(closed, event);
          expect(pressOf(next.flow)?.key).toBe(held.key);
        }
    }
  });

  it('the sheet and the Finish order step are never both up', () => {
    for (const state of states)
      if (state.flow.phase === 'asking') expect(stageOf(state.flow)).toBeNull();
  });

  /**
   * Found by these tests and fixed by the lead (wave 25). "Send to kitchen again" on a sheet
   * whose payment got no answer, then Escape or the backdrop while that FIRE is on its way:
   * the sheet is parked with `firing: true`. The FIRE answer used to update only an open
   * sheet, so Pay reopened the parked one with Record payment and Back off for good and the
   * press could not be sent again until the order left the screen. The answer now reaches
   * the parked sheet as well.
   */
  it('a press parked during a FIRE retry can be sent again once Pay reopens it', () => {
    let state = STATES['unrecorded:unknown']!;
    for (const event of ['FIRE_STARTED', 'CLOSE', 'FIRE_DONE', 'RESUME'])
      state = finishPayReducer(state, EVENTS[event]!);
    const stage = stageOf(state.flow);
    expect(stage).toMatchObject({ kind: 'unrecorded', canRecord: true });
    expect(stage?.kind === 'unrecorded' && stage.firing).not.toBe(true);
  });
});
