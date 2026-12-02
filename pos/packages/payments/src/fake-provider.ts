import { add, cents, subtract } from '@cassidys/domain';
import {
  ProviderError,
  type CheckoutRequest,
  type PaymentProvider,
  type PresentationFailure,
  type ProviderCheckout,
  type ProviderOperation,
  type ProviderReconciliation,
  type ProviderRefund,
  type RefundRequest,
} from './provider';

type Operation = 'createCheckout' | 'process' | 'capture' | 'cancel' | 'refund';
interface Receipt {
  fingerprint: string;
  response: ProviderCheckout | ProviderRefund;
}
const copy = <T>(value: T): T => structuredClone(value);
function identity(value: string, maxLength = 255): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    value.trim() !== value
  ) {
    throw new ProviderError('INVALID_INPUT');
  }
}
function amount(value: number, positive = false): void {
  if (!Number.isSafeInteger(value) || value < 0 || (positive && value === 0)) {
    throw new ProviderError('INVALID_INPUT');
  }
}
function total(base: number, tip: number): number {
  amount(base);
  amount(tip);
  return add(cents(base), cents(tip));
}

/** Test adapter only. No I/O, durable storage, real reader or production wiring.
 * Each instance is one account; mutation bodies run synchronously before returning
 * their promise. Idempotency receipts live for this instance only. T03 must test
 * the real adapter's finite replay window and durable hub reconciliation separately.
 */
export class FakeProvider implements PaymentProvider {
  private sequence = 0;
  private readonly checkouts = new Map<string, ProviderCheckout>();
  private readonly refunds = new Map<string, ProviderRefund>();
  private readonly receipts = new Map<string, Receipt>();
  private readonly lostReplies = new Set<Operation>();

  constructor(private readonly accountId: string) {
    identity(accountId);
  }

  loseNextReply(operation: Operation): void {
    this.lostReplies.add(operation);
  }

  async createCheckout(request: CheckoutRequest): Promise<ProviderCheckout> {
    const {
      key,
      locationId,
      orderId,
      attemptId,
      readerId,
      currency,
      baseCents,
      tipCents,
      captureMode,
    } = request;
    [locationId, orderId, attemptId, readerId].forEach((value) => {
      identity(value);
    });
    amount(baseCents, true);
    total(baseCents, tipCents);
    if (!['usd'].includes(currency) || !['MANUAL', 'AUTOMATIC'].includes(captureMode))
      throw new ProviderError('INVALID_INPUT');
    const normalized = {
      locationId,
      orderId,
      attemptId,
      readerId,
      currency,
      baseCents,
      tipCents,
      captureMode,
    };
    return this.execute('createCheckout', key, normalized, () => {
      if (
        [...this.checkouts.values()].some(
          (c) => c.locationId === locationId && c.attemptId === attemptId,
        )
      ) {
        throw new ProviderError('ATTEMPT_EXISTS');
      }
      const checkout: ProviderCheckout = {
        ...normalized,
        accountId: this.accountId,
        reference: this.id('checkout'),
        state: 'PENDING',
        capturedCents: 0,
        readerAction: 'IDLE',
        lastFailure: null,
      };
      this.checkouts.set(checkout.reference, checkout);
      return checkout;
    });
  }

  async getStatus(reference: string): Promise<ProviderCheckout> {
    return Promise.resolve(copy(this.checkout(reference)));
  }

  async process(request: ProviderOperation): Promise<ProviderCheckout> {
    const { key, reference } = request;
    identity(reference, 512);
    return this.execute('process', key, { reference }, () => {
      const current = this.checkout(reference);
      if (current.state !== 'PENDING' || current.readerAction !== 'IDLE')
        throw new ProviderError('INVALID_STATE');
      const next: ProviderCheckout = { ...current, readerAction: 'WAITING', lastFailure: null };
      this.checkouts.set(reference, next);
      return next;
    });
  }

  async capture(request: ProviderOperation): Promise<ProviderCheckout> {
    const { key, reference } = request;
    identity(reference, 512);
    return this.execute('capture', key, { reference }, () => {
      const current = this.checkout(reference);
      if (current.state !== 'AUTHORIZED') throw new ProviderError('INVALID_STATE');
      const next: ProviderCheckout = {
        ...current,
        state: 'CAPTURED',
        capturedCents: total(current.baseCents, current.tipCents),
      };
      this.checkouts.set(reference, next);
      return next;
    });
  }

  async cancel(request: ProviderOperation): Promise<ProviderCheckout> {
    const { key, reference } = request;
    identity(reference, 512);
    return this.execute('cancel', key, { reference }, () => {
      const current = this.checkout(reference);
      if (current.state !== 'PENDING' && current.state !== 'AUTHORIZED')
        throw new ProviderError('INVALID_STATE');
      const next: ProviderCheckout = {
        ...current,
        state: 'CANCELLED',
        readerAction: 'IDLE',
        lastFailure: null,
      };
      this.checkouts.set(reference, next);
      return next;
    });
  }

  async refund(request: RefundRequest): Promise<ProviderRefund> {
    const { key, reference, baseCents, tipCents } = request;
    identity(reference, 512);
    amount(total(baseCents, tipCents), true);
    return this.execute('refund', key, { reference, baseCents, tipCents }, () => {
      const current = this.checkout(reference);
      if (current.state !== 'CAPTURED') throw new ProviderError('INVALID_STATE');
      let remainingBase = cents(current.baseCents);
      let remainingTip = cents(current.tipCents);
      for (const refund of this.refunds.values()) {
        if (refund.checkoutReference !== reference || refund.state === 'FAILED') continue;
        remainingBase = subtract(remainingBase, cents(refund.baseCents));
        remainingTip = subtract(remainingTip, cents(refund.tipCents));
      }
      if (baseCents > remainingBase || tipCents > remainingTip)
        throw new ProviderError('REFUND_EXCEEDS_CAPTURE');
      const refund: ProviderRefund = {
        accountId: this.accountId,
        reference: this.id('refund'),
        checkoutReference: reference,
        baseCents,
        tipCents,
        state: 'PENDING',
      };
      this.refunds.set(refund.reference, refund);
      return refund;
    });
  }

  async reconcile(reference: string): Promise<ProviderReconciliation> {
    return Promise.resolve(
      copy({
        checkout: this.checkout(reference),
        refunds: [...this.refunds.values()].filter((r) => r.checkoutReference === reference),
      }),
    );
  }

  /** Simulated reader action, never part of the app-facing provider port. */
  present(reference: string, outcome: 'APPROVED' | PresentationFailure): void {
    if (!['APPROVED', 'DECLINED', 'READER_UNAVAILABLE'].includes(outcome))
      throw new ProviderError('INVALID_INPUT');
    const current = this.checkout(reference);
    if (current.state !== 'PENDING' || current.readerAction !== 'WAITING')
      throw new ProviderError('INVALID_STATE');
    if (outcome !== 'APPROVED') {
      this.checkouts.set(reference, { ...current, readerAction: 'IDLE', lastFailure: outcome });
      return;
    }
    const automatic = current.captureMode === 'AUTOMATIC';
    this.checkouts.set(reference, {
      ...current,
      state: automatic ? 'CAPTURED' : 'AUTHORIZED',
      lastFailure: null,
      readerAction: 'IDLE',
      capturedCents: automatic ? total(current.baseCents, current.tipCents) : 0,
    });
  }

  /** Pending remains reserved until a simulated provider confirms its outcome. */
  resolveRefund(reference: string, outcome: 'SUCCEEDED' | 'FAILED'): void {
    identity(reference, 512);
    if (!['SUCCEEDED', 'FAILED'].includes(outcome)) throw new ProviderError('INVALID_INPUT');
    const refund = this.refunds.get(reference);
    if (!refund) throw new ProviderError('NOT_FOUND');
    if (refund.state === outcome) return;
    if (refund.state !== 'PENDING') throw new ProviderError('INVALID_STATE');
    this.refunds.set(reference, { ...refund, state: outcome });
  }

  private id(kind: string): string {
    return `fake:${this.accountId}:${kind}:${++this.sequence}`;
  }
  private checkout(reference: string): ProviderCheckout {
    identity(reference, 512);
    const result = this.checkouts.get(reference);
    if (!result) throw new ProviderError('NOT_FOUND');
    return result;
  }
  private async execute<T extends ProviderCheckout | ProviderRefund>(
    operation: Operation,
    key: string,
    input: object,
    action: () => T,
  ): Promise<T> {
    identity(key);
    const fingerprint = JSON.stringify({ operation, input });
    const prior = this.receipts.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new ProviderError('KEY_REUSED');
      // The canonical fingerprint includes the operation, fixing its response type.
      return Promise.resolve(copy(prior.response) as T);
    }
    const response = action();
    this.receipts.set(key, { fingerprint, response: copy(response) });
    if (this.lostReplies.delete(operation)) throw new ProviderError('OUTCOME_UNKNOWN');
    return Promise.resolve(copy(response));
  }
}
