import {
  PaymentOperationCommandSchema,
  ProviderBindingSchema,
  type PaymentOperationCommand,
  type PaymentOperationResult,
  type ProviderBinding,
  type RefundCommand,
  type RefundResult,
} from '@cassidys/contracts';
import type { Clock } from '@cassidys/domain';
import {
  createStripeSandboxClient,
  decodeStripeIntent,
  decodeStripeReader,
  decodeStripeReaderHealth,
  stripeCheckoutParams,
  stripeFailure,
  validateStripeLocation,
  StripeBoundaryError,
  type StripeCheckoutContext,
} from './stripe-boundary';
import type { CheckoutRequest, ReaderHealth } from './provider';
import {
  decodeStripeRefund,
  isOwnRefund,
  originalCheckout,
  refusedRefund,
  savedRefund,
  stripeRefundParams,
} from './stripe-refunds';
export const STRIPE_OPERATION_VERSION = 'stripe-terminal/2026-10-28.endive/v1';
interface Validity {
  sentAt: string;
  leaseUntil: string;
  retryBefore: string;
}
/** Hub-only low-level transport. The hub must persist/claim this exact command,
 * serialize reader ownership until reconciliation, and save the returned receipt
 * before any further calls. This class never books money or retries a request. */
export class StripeSandboxTransport {
  private readonly client;
  private readonly binding: ProviderBinding;
  constructor(
    key: string,
    binding: unknown,
    private readonly clock: Clock,
  ) {
    this.binding = ProviderBindingSchema.parse(binding);
    if (
      this.binding.provider !== 'stripe' ||
      this.binding.environment !== 'TEST' ||
      !/^acct_[A-Za-z0-9]+$/.test(this.binding.accountId) ||
      !/^tml_[A-Za-z0-9]+$/.test(this.binding.terminalLocationId) ||
      !/^tmr_[A-Za-z0-9]+$/.test(this.binding.readerId)
    )
      throw new StripeBoundaryError('INVALID_INPUT');
    this.client = createStripeSandboxClient(key);
  }
  private saved(raw: unknown) {
    const command = PaymentOperationCommandSchema.parse(raw);
    if (
      command.adapterVersion !== STRIPE_OPERATION_VERSION ||
      JSON.stringify(command.intent.binding) !== JSON.stringify(this.binding)
    )
      throw new StripeBoundaryError('INVALID_INPUT');
    const request: CheckoutRequest = {
      key: command.key,
      locationId: command.locationId,
      orderId: command.intent.orderId,
      attemptId: command.attemptId,
      readerId: this.binding.readerId,
      currency: command.intent.currency,
      baseCents: command.intent.baseCents,
      tipCents: command.intent.tipCents,
      captureMode: command.intent.captureMode,
    };
    stripeCheckoutParams(request); // Validate USD provider limits before even a read request.
    if (command.reference !== null && !/^pi_[A-Za-z0-9]+$/.test(command.reference))
      throw new StripeBoundaryError('INVALID_INPUT');
    return { command, request };
  }
  private checkLease(validity: Validity) {
    const lease = Date.parse(validity.leaseUntil),
      deadline = Date.parse(validity.retryBefore),
      sentAt = Date.parse(validity.sentAt);
    if (
      !Number.isFinite(lease) ||
      !Number.isFinite(deadline) ||
      !Number.isFinite(sentAt) ||
      this.clock.now().getTime() < sentAt ||
      this.clock.now().getTime() >= Math.min(lease, deadline)
    )
      throw new StripeBoundaryError('OUTCOME_UNKNOWN');
  }
  private context(request: CheckoutRequest, reference: string): StripeCheckoutContext {
    return {
      request,
      reference,
      accountId: this.binding.accountId,
      terminalLocationId: this.binding.terminalLocationId,
    };
  }
  private async resources(request: CheckoutRequest, reference: string | null) {
    // Known globally identified resources anchor this key to the saved configuration.
    // Account identity originates from approved setup; no permission widening for /account.
    const [location, rawReader] = await Promise.all([
      this.client.terminal.locations.retrieve(this.binding.terminalLocationId),
      this.client.terminal.readers.retrieve(this.binding.readerId),
    ]);
    validateStripeLocation(location, this.binding.terminalLocationId);
    return decodeStripeReader(rawReader, {
      request,
      reference,
      accountId: this.binding.accountId,
      terminalLocationId: this.binding.terminalLocationId,
    });
  }
  private intentResult(
    raw: unknown,
    request: CheckoutRequest,
    reference: string,
  ): PaymentOperationResult {
    const decoded = decodeStripeIntent(raw, this.context(request, reference));
    return {
      kind: 'INTENT',
      reference,
      state: decoded.state,
      receivedCents: decoded.capturedCents,
    };
  }
  private readerResult(
    raw: unknown,
    request: CheckoutRequest,
    reference: string,
    kind: 'PROCESS' | 'CANCEL_READER',
  ): PaymentOperationResult {
    const decoded = decodeStripeReader(raw, this.context(request, reference));
    if (decoded.other || (kind === 'PROCESS' ? !decoded.ownAction : !decoded.cleared))
      throw new StripeBoundaryError('RESPONSE_MISMATCH');
    return {
      kind: 'READER',
      reference,
      action: decoded.waiting ? 'WAITING' : 'IDLE',
      failure: decoded.readerUnavailable
        ? 'READER_UNAVAILABLE'
        : decoded.declined
          ? 'DECLINED'
          : null,
    };
  }
  async execute(raw: unknown, validity: Validity): Promise<PaymentOperationResult> {
    try {
      const { command, request } = this.saved(raw);
      this.checkLease(validity);
      const reader = await this.resources(request, command.reference);
      // A caller must retain reader ownership across uncertain cancellation; Stripe
      // cancel_action itself has no intent condition or fencing parameter. Nothing is
      // created for, presented on or cancelled at a reader that is busy with another
      // payment. Cancelling or capturing this intent are the exceptions (M6-T10b): neither
      // involves the reader, so a payment that waited behind another one can always be
      // cancelled, and an approved card is never left uncaptured because the reader moved on.
      if (
        (reader.other && !['CANCEL_INTENT', 'CAPTURE'].includes(command.kind)) ||
        (['CREATE', 'PROCESS'].includes(command.kind) && reader.readerUnavailable)
      )
        throw new StripeBoundaryError('OUTCOME_UNKNOWN');
      const options = { idempotencyKey: command.key };
      if (command.kind === 'CREATE') {
        this.checkLease(validity);
        const created = await this.client.paymentIntents.create(
          stripeCheckoutParams(request),
          options,
        );
        // Decode this reply immediately. A secondary reader GET cannot lose its ID.
        if (typeof created.id !== 'string' || !/^pi_[A-Za-z0-9]{1,125}$/.test(created.id))
          throw new StripeBoundaryError('RESPONSE_MISMATCH');
        return this.intentResult(created, request, created.id);
      }
      const reference = command.reference;
      if (!reference) throw new StripeBoundaryError('INVALID_INPUT');
      const current = decodeStripeIntent(
        await this.client.paymentIntents.retrieve(reference),
        this.context(request, reference),
      );
      if (command.kind === 'PROCESS' && (current.state !== 'PENDING' || reader.waiting))
        throw new StripeBoundaryError('OUTCOME_UNKNOWN');
      if (command.kind === 'CAPTURE' && current.state !== 'AUTHORIZED')
        throw new StripeBoundaryError('OUTCOME_UNKNOWN');
      if (command.kind === 'CANCEL_INTENT' && ['CAPTURED', 'CANCELLED'].includes(current.state))
        throw new StripeBoundaryError('OUTCOME_UNKNOWN');
      this.checkLease(validity);
      switch (command.kind) {
        case 'PROCESS':
          return this.readerResult(
            await this.client.terminal.readers.processPaymentIntent(
              this.binding.readerId,
              { payment_intent: reference },
              options,
            ),
            request,
            reference,
            'PROCESS',
          );
        case 'CAPTURE':
          return this.intentResult(
            await this.client.paymentIntents.capture(
              reference,
              { amount_to_capture: request.baseCents + request.tipCents },
              options,
            ),
            request,
            reference,
          );
        case 'CANCEL_READER':
          return this.readerResult(
            await this.client.terminal.readers.cancelAction(this.binding.readerId, {}, options),
            request,
            reference,
            'CANCEL_READER',
          );
        case 'CANCEL_INTENT':
          return this.intentResult(
            await this.client.paymentIntents.cancel(reference, {}, options),
            request,
            reference,
          );
      }
    } catch (error) {
      throw stripeFailure(error);
    }
  }
  /** Read-only authenticated intent proof, independent of reader connectivity.
   * The hub persists this before deriving capture/cancellation and reconciling. */
  async observeIntent(raw: PaymentOperationCommand): Promise<PaymentOperationResult> {
    try {
      const { command, request } = this.saved(raw);
      if (!command.reference) throw new StripeBoundaryError('INVALID_INPUT');
      return this.intentResult(
        await this.client.paymentIntents.retrieve(command.reference),
        request,
        command.reference,
      );
    } catch (error) {
      throw stripeFailure(error);
    }
  }
  /** The configured reader's availability for the header light; reads only. */
  async readerHealth(): Promise<ReaderHealth> {
    try {
      return decodeStripeReaderHealth(
        await this.client.terminal.readers.retrieve(this.binding.readerId),
        this.binding,
      );
    } catch (error) {
      throw stripeFailure(error);
    }
  }
  /** Fetch after terminal reconciliation; idle is evidence for the same saved reader. */
  async observeReader(raw: PaymentOperationCommand): Promise<PaymentOperationResult> {
    try {
      const { command, request } = this.saved(raw);
      if (!command.reference) throw new StripeBoundaryError('INVALID_INPUT');
      const reader = decodeStripeReader(
        await this.client.terminal.readers.retrieve(this.binding.readerId),
        this.context(request, command.reference),
      );
      if (reader.other || reader.readerUnavailable)
        throw new StripeBoundaryError('OUTCOME_UNKNOWN');
      return {
        kind: 'READER',
        reference: command.reference,
        action: reader.waiting ? 'WAITING' : 'IDLE',
        failure: reader.declined ? 'DECLINED' : null,
      };
    } catch (error) {
      throw stripeFailure(error);
    }
  }
  /** The original checkout's PaymentIntent, decoded as strictly as at capture time. */
  private refundContext(command: RefundCommand): StripeCheckoutContext {
    return {
      request: originalCheckout(command),
      reference: command.paymentRef,
      accountId: this.binding.accountId,
      terminalLocationId: command.intent.binding.terminalLocationId,
    };
  }
  /**
   * M6-T09: refund this hub's own captured PaymentIntent. The PaymentIntent is read first
   * and must decode as the original checkout, captured; only then, inside the lease, one
   * refund under the saved idempotency key. The reader is not involved: Stripe returns the
   * money to the card. Any reply that does not prove an outcome throws.
   */
  async refund(raw: unknown, validity: Validity): Promise<RefundResult> {
    try {
      const command = savedRefund(raw, this.binding.accountId);
      this.checkLease(validity);
      const intent = decodeStripeIntent(
        await this.client.paymentIntents.retrieve(command.paymentRef),
        this.refundContext(command),
      );
      if (intent.state !== 'CAPTURED') throw new StripeBoundaryError('OUTCOME_UNKNOWN');
      this.checkLease(validity);
      let created: unknown;
      try {
        created = await this.client.refunds.create(stripeRefundParams(command), {
          idempotencyKey: command.key,
        });
      } catch (error) {
        const refused = refusedRefund(error, command);
        if (refused !== null) return refused;
        throw error;
      }
      return decodeStripeRefund(created, command);
    } catch (error) {
      throw stripeFailure(error);
    }
  }
  /**
   * Read-only: the refund by its Stripe id, or (no receipt yet) a search of the payment's
   * refunds for this refund's id. ABSENT only when the whole list was read.
   */
  async observeRefund(raw: unknown, reference: string | null): Promise<RefundResult> {
    try {
      const command = savedRefund(raw, this.binding.accountId);
      if (reference !== null) {
        if (!/^re_[A-Za-z0-9]+$/.test(reference)) throw new StripeBoundaryError('INVALID_INPUT');
        const found = decodeStripeRefund(await this.client.refunds.retrieve(reference), command);
        if (found.kind !== 'REFUND' || found.reference !== reference)
          throw new StripeBoundaryError('RESPONSE_MISMATCH');
        return found;
      }
      const page = await this.client.refunds.list({
        payment_intent: command.paymentRef,
        limit: 100,
      });
      const own = page.data.filter((refund) => isOwnRefund(refund, command));
      if (own.length > 1) throw new StripeBoundaryError('RESPONSE_MISMATCH');
      if (own[0] !== undefined) return decodeStripeRefund(own[0], command);
      if (page.has_more) throw new StripeBoundaryError('OUTCOME_UNKNOWN');
      return { kind: 'ABSENT', paymentRef: command.paymentRef };
    } catch (error) {
      throw stripeFailure(error);
    }
  }
}
