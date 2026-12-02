import type {
  PaymentOperationCommand,
  PaymentOperationResult,
  RefundCommand,
  RefundResult,
} from '@cassidys/contracts';
/**
 * Read-only reader availability for the terminals' header light (M6-T05d). Not payment
 * state: a busy reader may be busy with any action, and nothing here moves money.
 */
export interface ReaderHealth {
  readonly status: 'ONLINE' | 'OFFLINE';
  readonly busy: boolean;
}
export interface PaymentOperationTransport {
  /** Optional: transports that can read the configured reader's availability. */
  readerHealth?(): Promise<ReaderHealth>;
  execute(
    command: PaymentOperationCommand,
    validity: { sentAt: string; leaseUntil: string; retryBefore: string },
  ): Promise<PaymentOperationResult>;
  observeIntent(command: PaymentOperationCommand): Promise<PaymentOperationResult>;
  observeReader(command: PaymentOperationCommand): Promise<PaymentOperationResult>;
  /**
   * M6-T09, optional: refund this hub's captured PaymentIntent once, under the command's
   * saved key, inside the claimed lease. Throws when the outcome is not proven.
   */
  refund?(
    command: RefundCommand,
    validity: { sentAt: string; leaseUntil: string; retryBefore: string },
  ): Promise<RefundResult>;
  /** Read-only: the refund by its provider id, or a search of the payment's refunds by ours. */
  observeRefund?(command: RefundCommand, reference: string | null): Promise<RefundResult>;
}
/** Hub-only port. Observations are not permission checks, payment rows or journals. */
export interface CheckoutRequest {
  readonly key: string;
  readonly locationId: string;
  readonly orderId: string;
  readonly attemptId: string;
  readonly readerId: string;
  readonly currency: 'usd';
  readonly baseCents: number;
  readonly tipCents: number;
  readonly captureMode: 'MANUAL' | 'AUTOMATIC';
}
export interface ProviderOperation {
  readonly key: string;
  readonly reference: string;
}
export interface RefundRequest extends ProviderOperation {
  readonly baseCents: number;
  readonly tipCents: number;
}
export type PresentationFailure = 'DECLINED' | 'READER_UNAVAILABLE';
export interface ProviderCheckout extends Omit<CheckoutRequest, 'key'> {
  readonly accountId: string;
  readonly reference: string;
  readonly state: 'PENDING' | 'AUTHORIZED' | 'CAPTURED' | 'CANCELLED';
  readonly capturedCents: number;
  readonly readerAction: 'IDLE' | 'WAITING';
  readonly lastFailure: PresentationFailure | null;
}
export interface ProviderRefund {
  readonly accountId: string;
  readonly reference: string;
  readonly checkoutReference: string;
  readonly baseCents: number;
  readonly tipCents: number;
  readonly state: 'PENDING' | 'SUCCEEDED' | 'FAILED';
}
export interface ProviderReconciliation {
  readonly checkout: ProviderCheckout;
  readonly refunds: readonly ProviderRefund[];
}
export interface PaymentProvider {
  createCheckout(request: CheckoutRequest): Promise<ProviderCheckout>;
  /** Start/retry presentation on the same intent with a separately persisted key. */
  process(request: ProviderOperation): Promise<ProviderCheckout>;
  getStatus(reference: string): Promise<ProviderCheckout>;
  /** Capture the authorized base and tip exactly; adjustments require a future port. */
  capture(request: ProviderOperation): Promise<ProviderCheckout>;
  /** Confirm intent cancellation; reader-action cancellation alone is insufficient. */
  cancel(request: ProviderOperation): Promise<ProviderCheckout>;
  refund(request: RefundRequest): Promise<ProviderRefund>;
  /** Reconcile one known intent including all its refunds; not a payout report. */
  reconcile(reference: string): Promise<ProviderReconciliation>;
}
export type ProviderErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'KEY_REUSED'
  | 'ATTEMPT_EXISTS'
  | 'INVALID_STATE'
  | 'REFUND_EXCEEDS_CAPTURE'
  | 'OUTCOME_UNKNOWN';
export class ProviderError extends Error {
  constructor(readonly code: ProviderErrorCode) {
    super(code);
    this.name = 'ProviderError';
  }
}
