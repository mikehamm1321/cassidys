import {
  PaymentOperationCommandSchema,
  PaymentOperationResultSchema,
  type PaymentOperationResult,
  type ProviderBinding,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { PaymentOperationTransport } from '@cassidys/payments';
import type { Db } from '../db';
import { PaymentAttemptStore } from './payment-attempts';
import { PaymentOperationStore } from './payment-operations';
import { CheckoutRecoveryStore, CheckoutRecoveryError } from './checkout-recovery';
interface Adapter {
  adapterVersion: string;
  transport: PaymentOperationTransport;
}
class ConfigurationRequired extends Error {}
type Attempt = NonNullable<Awaited<ReturnType<PaymentAttemptStore['get']>>>;
/** Internal workflow, not an HTTP authorization boundary. Background recovery uses
 * original authorized intent; start/cancel callers must supply current authority. */
export class PaymentCheckoutGateway {
  private readonly attempts: PaymentAttemptStore;
  private readonly operations: PaymentOperationStore;
  private readonly recovery: CheckoutRecoveryStore;
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
    private readonly resolve: (binding: ProviderBinding, adapterVersion?: string) => Adapter | null,
  ) {
    this.attempts = new PaymentAttemptStore(db, clock, ids);
    this.operations = new PaymentOperationStore(db, clock, ids);
    this.recovery = new CheckoutRecoveryStore(db, clock, ids);
  }
  private async adapterFor(a: Attempt) {
    const saved = await this.db
      .selectFrom('payment_operations')
      .select('command')
      .where('attempt_id', '=', a.intent.attemptId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();
    const version = saved
      ? PaymentOperationCommandSchema.parse(saved.command).adapterVersion
      : undefined;
    const adapter = this.resolve(a.intent.binding, version);
    return adapter && (version === undefined || version === adapter.adapterVersion)
      ? adapter
      : null;
  }
  /** Reconstruct durable facts before network I/O, including crashes between receipt and observation. */
  private async replayReceipts(locationId: string, a: Attempt) {
    const rows = await this.db
      .selectFrom('payment_operations as o')
      .innerJoin('payment_operation_responses as r', 'r.operation_id', 'o.id')
      .select(['o.id', 'r.result', 'r.recorded_at'])
      .where('o.location_id', '=', locationId)
      .where('o.attempt_id', '=', a.intent.attemptId)
      .orderBy('r.recorded_at')
      .orderBy('r.send_id')
      .execute();
    let conflict = false;
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const result = PaymentOperationResultSchema.parse(row.result);
      if (
        rows.some(
          (other) =>
            other.id === row.id &&
            JSON.stringify(PaymentOperationResultSchema.parse(other.result)) !==
              JSON.stringify(result),
        )
      ) {
        conflict = true;
        continue;
      }
      if (result.kind === 'INTENT')
        await this.attempts.bindReference(
          locationId,
          a.intent.attemptId,
          a.intent.binding,
          result.reference,
        );
      await this.recovery.observe(
        locationId,
        a.intent.attemptId,
        `operation:${row.id}`,
        result,
        row.recorded_at,
      );
    }
    return conflict;
  }
  async start(locationId: string, intent: unknown, context: unknown) {
    const saved = await this.attempts.reserve(locationId, intent, context);
    return this.advance(locationId, saved.attemptId);
  }
  async cancel(locationId: string, id: string, context: unknown) {
    await this.recovery.requestCancel(locationId, id, context);
    return this.advance(locationId, id);
  }
  private context(locationId: string, a: Attempt, adapter: Adapter) {
    return PaymentOperationCommandSchema.parse({
      attemptId: a.intent.attemptId,
      kind: 'PROCESS',
      key: `observe:${a.intent.attemptId}`,
      adapterVersion: adapter.adapterVersion,
      locationId,
      intent: a.intent,
      reference: a.reference,
    });
  }
  private async run(
    locationId: string,
    a: Attempt,
    adapter: Adapter,
    kind: 'CREATE' | 'PROCESS' | 'CAPTURE' | 'CANCEL_READER' | 'CANCEL_INTENT',
  ) {
    const existing = await this.db
      .selectFrom('payment_operations')
      .select(['id', 'command'])
      .where('attempt_id', '=', a.intent.attemptId)
      .where('operation_key', '=', `${a.intent.attemptId}:${kind}:1`)
      .executeTakeFirst();
    const op = existing
      ? { id: existing.id, command: PaymentOperationCommandSchema.parse(existing.command) }
      : await this.operations.prepare(locationId, {
          attemptId: a.intent.attemptId,
          kind,
          key: `${a.intent.attemptId}:${kind}:1`,
          adapterVersion: adapter.adapterVersion,
        });
    const pinned = this.resolve(a.intent.binding, op.command.adapterVersion);
    if (pinned?.adapterVersion !== op.command.adapterVersion) throw new ConfigurationRequired();
    let claim = await this.operations.claim(locationId, op.id);
    if (claim.state === 'SEND') {
      const result = await pinned.transport.execute(claim.command, claim);
      await this.operations.complete(locationId, op.id, claim.sendId, result);
      claim = await this.operations.claim(locationId, op.id);
    }
    if (claim.state !== 'DONE') return null;
    await this.replayReceipts(locationId, a);
    return claim.result;
  }
  private async finish(locationId: string, id: string, state: 'CAPTURED' | 'CANCELLED') {
    let released = false;
    const a = await this.attempts.get(locationId, id);
    if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
    const adapter = await this.adapterFor(a);
    if (adapter && a.reference) {
      try {
        const cancel = await this.db
          .selectFrom('payment_operations')
          .select('id')
          .where('attempt_id', '=', id)
          .where('kind', '=', 'CANCEL_READER')
          .executeTakeFirst();
        if (cancel) await this.run(locationId, a, adapter, 'CANCEL_READER');
        const result = await adapter.transport.observeReader(this.context(locationId, a, adapter));
        const proof = await this.recovery.observe(
          locationId,
          id,
          `reader:${this.ids.next()}`,
          result,
        );
        released = await this.recovery.releaseReader(locationId, id, proof.id);
      } catch {
        /* Payment truth survives reader/network failure; durable ownership stays held. */
      }
    }
    return { attemptId: id, state, readerReleased: released };
  }
  private async terminal(locationId: string, a: Attempt, result: PaymentOperationResult) {
    if (result.kind !== 'INTENT') return null;
    const id = a.intent.attemptId;
    if (result.state === 'CAPTURED') {
      const entry = await this.recovery.applyCapture(locationId, id);
      if (entry?.state !== 'APPLIED') return { attemptId: id, state: 'EXCEPTION' };
      return this.finish(locationId, id, 'CAPTURED');
    }
    if (result.state === 'CANCELLED') {
      await this.attempts.releaseCancelled(locationId, id, {
        binding: a.intent.binding,
        reference: result.reference,
        state: 'CANCELLED',
      });
      return this.finish(locationId, id, 'CANCELLED');
    }
    return null;
  }
  async advance(locationId: string, id: string) {
    let a = await this.attempts.get(locationId, id);
    if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
    try {
      const conflictingReceipt = await this.replayReceipts(locationId, a);
      // Apply already-persisted evidence even while Stripe is unavailable.
      if (await this.recovery.firstCapture(locationId, id)) {
        const entry = await this.recovery.applyCapture(locationId, id);
        return entry?.state === 'APPLIED'
          ? await this.finish(locationId, id, 'CAPTURED')
          : { attemptId: id, state: 'EXCEPTION' };
      }
      if (a.state !== 'RESERVED') return await this.finish(locationId, id, a.state);
      const cancellation = await this.recovery.firstCancellation(locationId, id);
      if (cancellation)
        return (
          (await this.terminal(
            locationId,
            a,
            PaymentOperationResultSchema.parse(cancellation.result),
          )) ?? { attemptId: id, state: 'UNKNOWN' }
        );
      if (conflictingReceipt) return { attemptId: id, state: 'EXCEPTION' };
      a = await this.attempts.get(locationId, id);
      if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
      const adapter = await this.adapterFor(a);
      if (!adapter) return { attemptId: id, state: 'CONFIGURATION_REQUIRED' };
      if (!(await this.recovery.acquireReader(locationId, id)))
        return { attemptId: id, state: 'READER_BUSY' };
      if (!a.reference) {
        const created = await this.run(locationId, a, adapter, 'CREATE');
        if (!created) return { attemptId: id, state: 'UNKNOWN' };
        a = await this.attempts.get(locationId, id);
        if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
        const terminal = await this.terminal(locationId, a, created);
        if (terminal) return terminal;
      }
      const observed = await adapter.transport.observeIntent(this.context(locationId, a, adapter));
      await this.recovery.observe(locationId, id, `poll:${this.ids.next()}`, observed);
      const terminal = await this.terminal(locationId, a, observed);
      if (terminal) return terminal;
      if (await this.recovery.cancelRequested(locationId, id)) {
        if (!(await this.run(locationId, a, adapter, 'CANCEL_READER')))
          return { attemptId: id, state: 'UNKNOWN' };
        const cancelled = await this.run(locationId, a, adapter, 'CANCEL_INTENT');
        return cancelled
          ? ((await this.terminal(locationId, a, cancelled)) ?? { attemptId: id, state: 'UNKNOWN' })
          : { attemptId: id, state: 'UNKNOWN' };
      }
      if (observed.kind === 'INTENT' && observed.state === 'AUTHORIZED') {
        const captured = await this.run(locationId, a, adapter, 'CAPTURE');
        return captured
          ? ((await this.terminal(locationId, a, captured)) ?? { attemptId: id, state: 'UNKNOWN' })
          : { attemptId: id, state: 'UNKNOWN' };
      }
      const reader = await adapter.transport.observeReader(this.context(locationId, a, adapter));
      await this.recovery.observe(locationId, id, `reader:${this.ids.next()}`, reader);
      if (reader.kind === 'READER' && reader.failure === 'DECLINED')
        return { attemptId: id, state: 'DECLINED' };
      if (reader.kind === 'READER' && reader.action === 'WAITING')
        return { attemptId: id, state: 'WAITING' };
      const processed = await this.run(locationId, a, adapter, 'PROCESS');
      return { attemptId: id, state: processed ? 'WAITING' : 'UNKNOWN' };
    } catch (error) {
      // No new key, release, or made-up failure after a transport/DB interruption.
      return {
        attemptId: id,
        state: error instanceof ConfigurationRequired ? 'CONFIGURATION_REQUIRED' : 'UNKNOWN',
      };
    }
  }
}
