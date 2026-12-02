import { add, cents, subtract, ZERO, type Cents } from '@cassidys/domain';

export interface DriverSettlementScope {
  readonly locationId: string;
  readonly shiftId: string;
  readonly driverId: string;
}
export interface TipAllocation {
  readonly tipEntryId: string;
  readonly amountCents: number;
}
type Movement =
  | {
      readonly type: 'BANK_ISSUED' | 'CASH_HANDED_IN';
      readonly drawerId: string;
      readonly amountCents: number;
    }
  | {
      readonly type: 'CASH_CAPTURED' | 'CARD_TIP_EARNED';
      readonly paymentId: string;
      readonly orderId: string;
      readonly amountCents: number;
    }
  | {
      readonly type: 'CARD_TIP_PAID';
      readonly drawerId: string;
      readonly allocations: readonly TipAllocation[];
    }
  | {
      /**
       * Q-89: money given back to a customer out of the cash this driver still holds, for one
       * payment the driver collected. It lowers what the driver hands in.
       */
      readonly type: 'CASH_RETURNED';
      readonly paymentId: string;
      readonly orderId: string;
      readonly amountCents: number;
    }
  | { readonly type: 'CASH_TIPS_DECLARED'; readonly amountCents: number }
  | { readonly type: 'VARIANCE_ACCEPTED'; readonly deltaCents: number; readonly reason: string }
  | { readonly type: 'REVERSAL'; readonly entryId: string; readonly reason: string };
export interface DriverSettlementEntry extends DriverSettlementScope {
  readonly id: string;
  /** Durable command receipt key. The future store must replay, never append it twice. */
  readonly key: string;
  readonly actorId: string;
  readonly deviceId: string;
  readonly recordedAt: string;
  readonly movement: Movement;
}
export interface DriverSettlementProjection {
  /** Shop cash still held. A negative balance is an over-hand-in requiring review. */
  readonly cashBalanceCents: Cents;
  readonly cardTipsOwedCents: Cents;
  readonly declaredCashTipsCents: Cents;
  readonly countedCashCents: Cents | null;
  /** Count minus shop cash balance; negative means short. Does not post a movement. */
  readonly varianceCents: Cents | null;
  readonly drawerChanges: readonly { drawerId: string; deltaCents: Cents }[];
  readonly unpaidCardTips: readonly { tipEntryId: string; remainingCents: Cents }[];
}
function fail(code: string): never {
  throw new Error(code);
}
function required(value: string): void {
  if (typeof value !== 'string' || !value.trim()) fail('REFERENCE_REQUIRED');
}
function positive(value: number): Cents {
  const amount = cents(value);
  if (amount <= 0) fail('POSITIVE_CENTS_REQUIRED');
  return amount;
}
/** Q-82: a bank may be $0 (sent out with no cash); still a recorded bank. */
function nonNegative(value: number): Cents {
  const amount = cents(value);
  if (amount < 0) fail('POSITIVE_CENTS_REQUIRED');
  return amount;
}

/**
 * Pure projection of a single driver's ordered, committed ledger facts. It neither
 * authorizes nor records payments, moves cash, issues refunds, or settles a shift.
 * The store must supply immutable sequence order and atomically enforce command
 * replay, captured-payment links, current authorization and location ownership.
 */
export function projectDriverSettlement(
  scope: DriverSettlementScope,
  entries: readonly DriverSettlementEntry[],
  countedCashCents?: number,
): DriverSettlementProjection {
  for (const ref of [scope.locationId, scope.shiftId, scope.driverId]) required(ref);
  let cash = ZERO,
    cashTips = ZERO;
  const seen = new Map<string, DriverSettlementEntry>(),
    keys = new Set<string>(),
    payments = new Set<string>(),
    /** Cash each payment brought in and has not given back: the room left for a return. */
    held = new Map<string, Cents>(),
    reversed = new Set<string>(),
    drawers = new Map<string, Cents>(),
    tips = new Map<string, { earned: Cents; paid: Cents }>();
  const drawer = (id: string, amount: Cents) => {
    required(id);
    drawers.set(id, add(drawers.get(id) ?? ZERO, amount));
  };
  const apply = (entry: DriverSettlementEntry, undo: boolean) => {
    const move = entry.movement;
    const signed = (amount: Cents) => (undo ? subtract(ZERO, amount) : amount);
    switch (move.type) {
      case 'VARIANCE_ACCEPTED': {
        const delta = cents(move.deltaCents);
        if (!move.reason.trim()) fail('REASON_REQUIRED');
        if (delta === 0 || (!undo && delta !== subtract(ZERO, cash))) fail('VARIANCE_MISMATCH');
        cash = add(cash, signed(delta));
        break;
      }
      case 'BANK_ISSUED': {
        const amount = signed(nonNegative(move.amountCents));
        cash = add(cash, amount);
        drawer(move.drawerId, subtract(ZERO, amount));
        break;
      }
      case 'CASH_CAPTURED': {
        const amount = signed(positive(move.amountCents));
        const left = add(held.get(move.paymentId) ?? ZERO, amount);
        // A capture taken back after part of it was returned would leave less than nothing.
        if (left < 0) fail('RETURN_EXCEEDS_CAPTURE');
        cash = add(cash, amount);
        held.set(move.paymentId, left);
        break;
      }
      case 'CASH_RETURNED': {
        const amount = positive(move.amountCents);
        const room = held.get(move.paymentId);
        if (room === undefined) fail('RETURN_WITHOUT_CAPTURE');
        const left = subtract(room, signed(amount));
        if (left < 0) fail('RETURN_EXCEEDS_CAPTURE');
        held.set(move.paymentId, left);
        cash = subtract(cash, signed(amount));
        break;
      }
      case 'CASH_HANDED_IN': {
        const amount = signed(positive(move.amountCents));
        cash = subtract(cash, amount);
        drawer(move.drawerId, amount);
        break;
      }
      case 'CASH_TIPS_DECLARED':
        cashTips = add(cashTips, signed(positive(move.amountCents)));
        break;
      case 'CARD_TIP_EARNED':
        if (undo) {
          if (tips.get(entry.id)?.paid !== ZERO) fail('TIP_ALREADY_PAID');
          tips.delete(entry.id);
        } else tips.set(entry.id, { earned: positive(move.amountCents), paid: ZERO });
        break;
      case 'CARD_TIP_PAID': {
        if (!move.allocations.length) fail('EMPTY_ALLOCATION');
        const allocated = new Set<string>();
        let total = ZERO;
        for (const allocation of move.allocations) {
          required(allocation.tipEntryId);
          if (allocated.has(allocation.tipEntryId)) fail('DUPLICATE_ALLOCATION');
          allocated.add(allocation.tipEntryId);
          const tip = tips.get(allocation.tipEntryId);
          if (!tip) fail('TIP_NOT_FOUND');
          const amount = signed(positive(allocation.amountCents));
          const next = add(tip.paid, amount);
          if (next < 0 || next > tip.earned) fail('TIP_OVERPAID');
          tip.paid = next;
          total = add(total, amount);
        }
        drawer(move.drawerId, subtract(ZERO, total));
        break;
      }
      default:
        fail('UNKNOWN_MOVEMENT');
    }
  };
  for (const entry of entries) {
    if (
      entry.locationId !== scope.locationId ||
      entry.shiftId !== scope.shiftId ||
      entry.driverId !== scope.driverId
    )
      fail('SCOPE_MISMATCH');
    for (const ref of [entry.id, entry.key, entry.actorId, entry.deviceId]) required(ref);
    if (!Number.isFinite(Date.parse(entry.recordedAt))) fail('INVALID_TIMESTAMP');
    if (seen.has(entry.id)) fail('DUPLICATE_ENTRY');
    if (keys.has(entry.key)) fail('DUPLICATE_KEY');
    const movement = entry.movement;
    if (movement.type === 'REVERSAL') {
      if (!movement.reason.trim()) fail('REASON_REQUIRED');
      const original = seen.get(movement.entryId);
      if (!original) fail('REVERSAL_NOT_FOUND');
      if (original.movement.type === 'REVERSAL') fail('REVERSAL_OF_REVERSAL');
      if (reversed.has(original.id)) fail('ALREADY_REVERSED');
      apply(original, true);
      reversed.add(original.id);
    } else {
      if (movement.type === 'CASH_CAPTURED' || movement.type === 'CARD_TIP_EARNED') {
        required(movement.paymentId);
        required(movement.orderId);
        if (payments.has(movement.paymentId)) fail('DUPLICATE_PAYMENT');
        payments.add(movement.paymentId);
      }
      apply(entry, false);
    }
    seen.set(entry.id, entry);
    keys.add(entry.key);
  }
  let owed = ZERO;
  const unpaidCardTips = [...tips]
    .map(([tipEntryId, tip]) => {
      const remainingCents = subtract(tip.earned, tip.paid);
      owed = add(owed, remainingCents);
      return { tipEntryId, remainingCents };
    })
    .filter((tip) => tip.remainingCents > 0);
  const counted = countedCashCents === undefined ? null : cents(countedCashCents);
  if (counted !== null && counted < 0) fail('NEGATIVE_COUNT');
  return {
    cashBalanceCents: cash,
    cardTipsOwedCents: owed,
    declaredCashTipsCents: cashTips,
    countedCashCents: counted,
    varianceCents: counted === null ? null : subtract(counted, cash),
    drawerChanges: [...drawers].map(([drawerId, deltaCents]) => ({ drawerId, deltaCents })),
    unpaidCardTips,
  };
}
