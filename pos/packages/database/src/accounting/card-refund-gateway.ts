import type {
  CardRefundRequest,
  CardRefundStatus,
  OrderCardRefunds,
  ProviderBinding,
  RefundResult,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { PaymentOperationTransport } from '@cassidys/payments';
import type { Db } from '../db';
import { CardRefundStore, type RefundAuthority } from './card-refunds';

interface Adapter {
  adapterVersion: string;
  transport: PaymentOperationTransport;
}

/**
 * Where one advance left a refund, for the recovery scheduler's pacing: SETTLED (nothing
 * left to do), PENDING (Stripe still working: poll slowly), WAITING (a lease or the search
 * delay), UNKNOWN (no proven outcome yet: retry soon), CONFIGURATION_REQUIRED (this hub
 * cannot reach the payment's account), EXCEPTION (a receipt could not be applied).
 */
export interface RefundStep {
  refundId: string;
  state: 'SETTLED' | 'PENDING' | 'WAITING' | 'UNKNOWN' | 'CONFIGURATION_REQUIRED' | 'EXCEPTION';
  /** The boundary's code when the provider call threw (never provider text). */
  error?: string;
}

/**
 * Internal refund workflow (M6-T09), not an authorization boundary: `request` callers have
 * already checked REFUND or bound a manager approval to this refund. Background recovery
 * only finishes what was requested: the same saved command, the same key.
 */
export class CardRefundGateway {
  private readonly store: CardRefundStore;
  constructor(
    db: Db,
    clock: Clock,
    ids: IdGen,
    private readonly resolve: (binding: ProviderBinding, adapterVersion?: string) => Adapter | null,
  ) {
    this.store = new CardRefundStore(db, clock, ids);
  }

  private adapterVersion = (binding: ProviderBinding) =>
    this.resolve(binding)?.adapterVersion ?? null;

  /** Save the refund (amount held), then try Stripe once right away. */
  async request(
    locationId: string,
    input: CardRefundRequest,
    authority: RefundAuthority,
  ): Promise<CardRefundStatus> {
    const saved = await this.store.request(locationId, input, authority, this.adapterVersion);
    await this.advance(locationId, saved.refundId);
    return (await this.store.status(locationId, saved.refundId)) ?? saved;
  }

  async advance(locationId: string, refundId: string): Promise<RefundStep> {
    // A few steps at most: send, apply, and one poll of a refund Stripe left pending.
    for (let i = 0; i < 4; i += 1) {
      const claim = await this.store.claim(locationId, refundId);
      if (claim.state === 'SETTLED') return { refundId, state: 'SETTLED' };
      if (claim.state === 'WAIT') return { refundId, state: 'WAITING' };
      if (claim.state === 'APPLY') {
        try {
          await this.store.apply(locationId, refundId);
        } catch {
          return { refundId, state: 'EXCEPTION' };
        }
        continue;
      }
      const adapter = this.resolve(claim.command.intent.binding, claim.command.adapterVersion);
      if (
        adapter?.adapterVersion !== claim.command.adapterVersion ||
        adapter.transport.refund === undefined ||
        adapter.transport.observeRefund === undefined
      )
        return { refundId, state: 'CONFIGURATION_REQUIRED' };
      let result: RefundResult;
      try {
        result =
          claim.state === 'SEND'
            ? await adapter.transport.refund(claim.command, claim.validity)
            : await adapter.transport.observeRefund(
                claim.command,
                claim.state === 'POLL' ? claim.reference : null,
              );
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        return {
          refundId,
          state: code === 'PROVIDER_ACCESS_DENIED' ? 'CONFIGURATION_REQUIRED' : 'UNKNOWN',
          ...(typeof code === 'string' ? { error: code } : {}),
        };
      }
      await this.store.record(
        locationId,
        refundId,
        claim.state === 'SEND' ? claim.sendId : null,
        result,
      );
      let after: CardRefundStatus;
      try {
        after = await this.store.apply(locationId, refundId);
      } catch {
        return { refundId, state: 'EXCEPTION' };
      }
      // Pending at Stripe: polled on the scheduler's slow path, not in a tight loop here.
      if (after.state === 'PENDING') return { refundId, state: 'PENDING' };
    }
    return { refundId, state: 'UNKNOWN' };
  }

  status(locationId: string, refundId: string) {
    return this.store.status(locationId, refundId);
  }
  forOrder(locationId: string, orderId: string): Promise<OrderCardRefunds> {
    return this.store.forOrder(locationId, orderId, this.adapterVersion);
  }
  pending(locationId: string, limit: number, after?: string) {
    return this.store.pending(locationId, limit, after);
  }
  attention(locationId: string) {
    return this.store.attention(locationId);
  }
}
