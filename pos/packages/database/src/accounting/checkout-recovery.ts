import {
  PaymentOperationResultSchema,
  PaymentReservationSchema,
  ReservationContextSchema,
  type PaymentOperationResult,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { VerifiedCardInboxStore } from './card-inbox';
export class CheckoutRecoveryError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'KEY_REUSED' | 'RESPONSE_MISMATCH' | 'FORBIDDEN' | 'NOT_DECLINED',
  ) {
    super(kind);
  }
}
/** Trusted hub recovery primitives; observations are authenticated by the transport.
 * Reader observations used for release must be fetched after terminal reconciliation. */
export class CheckoutRecoveryStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}
  private async attempt(trx: Transaction<Database>, locationId: string, id: string) {
    const found = await trx
      .selectFrom('payment_attempts')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!found) throw new CheckoutRecoveryError('NOT_FOUND');
    return found;
  }
  async acquireReader(locationId: string, id: string) {
    return this.db.transaction().execute(async (trx) => {
      const a = await this.attempt(trx, locationId, id),
        intent = PaymentReservationSchema.parse(a.intent);
      if (a.state !== 'RESERVED') return false;
      await trx
        .insertInto('checkout_reader_claims')
        .values({
          attempt_id: id,
          location_id: locationId,
          provider_name: a.provider_name,
          provider_environment: a.provider_environment,
          provider_account_id: a.provider_account_id,
          reader_id: intent.binding.readerId,
          acquired_at: this.clock.now(),
          release_observation_id: null,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
      const claim = await trx
        .selectFrom('checkout_reader_claims')
        .select('release_observation_id')
        .where('attempt_id', '=', id)
        .executeTakeFirst();
      return claim?.release_observation_id === null;
    });
  }
  /** Highest observation ordinal so far; take it BEFORE a provider read and pass it to observe. */
  async cursor(locationId: string, id: string): Promise<number> {
    const row = await this.db
      .selectFrom('checkout_observations')
      .select(({ fn }) => fn.max<number | null>('ordinal').as('n'))
      .where('location_id', '=', locationId)
      .where('attempt_id', '=', id)
      .executeTakeFirst();
    return row?.n ?? 0;
  }
  /**
   * Save one authenticated observation. `observedAfter` is the cursor taken before the
   * provider read began: evidence about a presentation counts only when its read started
   * after that presentation's receipt. Operation receipts pass none.
   */
  async observe(
    locationId: string,
    id: string,
    key: string,
    raw: unknown,
    recordedAt = this.clock.now(),
    observedAfter: number | null = null,
  ) {
    const result = PaymentOperationResultSchema.parse(raw);
    if (!key.trim() || key.trim() !== key || key.length > 128)
      throw new CheckoutRecoveryError('KEY_REUSED');
    return this.db.transaction().execute(async (trx) => {
      const a = await this.attempt(trx, locationId, id);
      if (
        result.reference !== a.provider_ref ||
        (result.kind === 'INTENT' &&
          result.receivedCents !== (result.state === 'CAPTURED' ? a.base_cents + a.tip_cents : 0))
      )
        throw new CheckoutRecoveryError('RESPONSE_MISMATCH');
      const prior = await trx
        .selectFrom('checkout_observations')
        .selectAll()
        .where('attempt_id', '=', id)
        .where('observation_key', '=', key)
        .executeTakeFirst();
      if (prior) {
        if (
          JSON.stringify(PaymentOperationResultSchema.parse(prior.result)) !==
          JSON.stringify(result)
        )
          throw new CheckoutRecoveryError('KEY_REUSED');
        return prior;
      }
      const last = await trx
        .selectFrom('checkout_observations')
        .select('ordinal')
        .where('attempt_id', '=', id)
        .orderBy('ordinal', 'desc')
        .limit(1)
        .executeTakeFirst();
      return trx
        .insertInto('checkout_observations')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          attempt_id: id,
          attempt_version: a.version,
          ordinal: (last?.ordinal ?? 0) + 1,
          observation_key: key,
          result: JSON.stringify(result),
          recorded_at: recordedAt,
          observed_after: observedAfter,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }
  async firstCapture(locationId: string, id: string) {
    return (
      (await this.db
        .selectFrom('checkout_observations')
        .selectAll()
        .where('location_id', '=', locationId)
        .where('attempt_id', '=', id)
        .where(sql<boolean>`result->>'kind'='INTENT' AND result->>'state'='CAPTURED'`)
        .orderBy('ordinal')
        .limit(1)
        .executeTakeFirst()) ?? null
    );
  }
  async firstCancellation(locationId: string, id: string) {
    return (
      (await this.db
        .selectFrom('checkout_observations')
        .selectAll()
        .where('location_id', '=', locationId)
        .where('attempt_id', '=', id)
        .where(sql<boolean>`result->>'kind'='INTENT' AND result->>'state'='CANCELLED'`)
        .orderBy('ordinal')
        .limit(1)
        .executeTakeFirst()) ?? null
    );
  }
  /** The timestamp is FIRST VERIFIED HUB OBSERVATION, not invented provider capture time. */
  async applyCapture(locationId: string, id: string) {
    const proof = await this.firstCapture(locationId, id);
    if (!proof) return null;
    const a = await this.db
      .selectFrom('payment_attempts')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const intent = PaymentReservationSchema.parse(a.intent),
      result = PaymentOperationResultSchema.parse(proof.result);
    const inbox = new VerifiedCardInboxStore(this.db, this.clock, this.ids);
    const entry = await inbox.observe(locationId, {
      source: proof.observation_key.startsWith('operation:') ? 'OPERATION' : 'POLL',
      eventRef: `attempt:${id}:capture`,
      actor: a.actor,
      capture: {
        status: 'CAPTURED',
        attemptId: id,
        orderId: a.order_id,
        expectedRevision: intent.expectedRevision,
        providerScope: { provider: a.provider_name, environment: a.provider_environment },
        providerAccountId: a.provider_account_id,
        providerRef: result.reference,
        amountCents: a.base_cents,
        tipCents: a.tip_cents,
        capturedAt: proof.recorded_at.toISOString(),
      },
    });
    await inbox.apply(locationId, entry.id);
    return inbox.get(locationId, entry.id);
  }
  async requestCancel(locationId: string, id: string, rawContext: unknown) {
    const context = ReservationContextSchema.parse(rawContext);
    if (!context.canCollect) throw new CheckoutRecoveryError('FORBIDDEN');
    await this.db.transaction().execute(async (trx) => {
      await this.attempt(trx, locationId, id);
      const prior = await trx
        .selectFrom('checkout_cancel_requests')
        .selectAll()
        .where('attempt_id', '=', id)
        .executeTakeFirst();
      if (prior) {
        if (
          prior.request_key !== context.key ||
          JSON.stringify(
            ReservationContextSchema.parse({
              key: prior.request_key,
              actor: prior.actor,
              canCollect: true,
            }).actor,
          ) !== JSON.stringify(context.actor)
        )
          throw new CheckoutRecoveryError('KEY_REUSED');
        return;
      }
      await trx
        .insertInto('checkout_cancel_requests')
        .values({
          attempt_id: id,
          location_id: locationId,
          request_key: context.key,
          actor: JSON.stringify(context.actor),
          recorded_at: this.clock.now(),
        })
        .execute();
    });
  }
  async cancelRequested(locationId: string, id: string) {
    return Boolean(
      await this.db
        .selectFrom('checkout_cancel_requests')
        .select('attempt_id')
        .where('location_id', '=', locationId)
        .where('attempt_id', '=', id)
        .executeTakeFirst(),
    );
  }
  async releaseReader(locationId: string, id: string, observationId: string) {
    return this.db.transaction().execute(async (trx) => {
      const a = await this.attempt(trx, locationId, id);
      const claim = await trx
        .selectFrom('checkout_reader_claims')
        .selectAll()
        .where('attempt_id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!claim) return false;
      if (claim.release_observation_id) return true;
      const proof = await trx
        .selectFrom('checkout_observations')
        .selectAll()
        .where('id', '=', observationId)
        .where('attempt_id', '=', id)
        .executeTakeFirst();
      const result: PaymentOperationResult | null = proof
        ? PaymentOperationResultSchema.parse(proof.result)
        : null;
      if (
        a.state === 'RESERVED' ||
        proof?.attempt_version !== a.version ||
        result?.kind !== 'READER' ||
        result.action !== 'IDLE' ||
        result.failure === 'READER_UNAVAILABLE'
      )
        return false;
      const uncertain = await sql<{
        found: boolean;
      }>`SELECT EXISTS(SELECT 1 FROM payment_operations o WHERE o.attempt_id=${id} AND o.kind='CANCEL_READER'
        AND EXISTS(SELECT 1 FROM payment_operation_sends s WHERE s.operation_id=o.id)
        AND NOT EXISTS(SELECT 1 FROM payment_operation_responses r WHERE r.operation_id=o.id GROUP BY r.operation_id
          HAVING count(DISTINCT r.result)=1 AND bool_and(r.result->>'kind'='READER' AND r.result->>'action'='IDLE'))) AS found`.execute(
        trx,
      );
      if (uncertain.rows[0]?.found) return false;
      await trx
        .updateTable('checkout_reader_claims')
        .set({ release_observation_id: observationId })
        .where('attempt_id', '=', id)
        .execute();
      return true;
    });
  }
  /**
   * M6-T10b: a manager releases a reader the hub still holds. The caller checked the
   * manager's authority and took `observationId` as a fresh reader reading just now. Never
   * without that idle reading; the payment must be final (finished here, or a saved Stripe
   * reading says captured or cancelled); and an unconfirmed reader cancel must be stopped
   * and at least ten minutes past its last send's lease, so it cannot still land on the next
   * customer's card. The first call that finds the reader idle stops that cancel for good (a
   * MANAGER_STOPPED block: recovery would otherwise send it again every minute and the ten
   * minutes would never pass) and answers CANCEL_IN_FLIGHT with the time to ask again. The
   * database trigger enforces the same rules. Recorded with who released it.
   */
  async managerRelease(
    locationId: string,
    id: string,
    actor: { employeeId: string; deviceId: string },
    observationId: string,
    requestId: string | null = null,
  ): Promise<ReaderRelease> {
    return this.db.transaction().execute(async (trx) => {
      // The reader cancel first, like every send of it (operation, then claim): a send
      // either committed before this and counts below, or comes after the stop and is refused.
      const readerCancel = () =>
        trx
          .selectFrom('payment_operations')
          .select('id')
          .where('location_id', '=', locationId)
          .where('attempt_id', '=', id)
          .where('kind', '=', 'CANCEL_READER')
          .forUpdate()
          .executeTakeFirst();
      const early = await readerCancel();
      const a = await this.attempt(trx, locationId, id);
      // One prepared while this waited for the attempt is committed by now (preparing holds
      // the attempt row): look again, so its sends are never missed.
      const cancelOp = early ?? (await readerCancel());
      const claim = await trx
        .selectFrom('checkout_reader_claims')
        .selectAll()
        .where('attempt_id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!claim || claim.release_observation_id) return { released: true, reason: 'NOT_HELD' };
      const proof = await trx
        .selectFrom('checkout_observations')
        .selectAll()
        .where('id', '=', observationId)
        .where('attempt_id', '=', id)
        .executeTakeFirst();
      if (!proof) throw new CheckoutRecoveryError('NOT_FOUND');
      if (a.state === 'RESERVED') {
        const final = await sql<{
          found: boolean;
        }>`SELECT EXISTS(SELECT 1 FROM checkout_observations p
          WHERE p.attempt_id=${id} AND p.result->>'kind'='INTENT'
          AND p.result->>'state' IN ('CAPTURED','CANCELLED')) AS found`.execute(trx);
        if (!final.rows[0]?.found) return { released: false, reason: 'PAYMENT_OPEN' };
      }
      const reading = PaymentOperationResultSchema.parse(proof.result);
      if (
        proof.attempt_version !== a.version ||
        reading.kind !== 'READER' ||
        reading.action !== 'IDLE' ||
        reading.failure === 'READER_UNAVAILABLE'
      )
        return { released: false, reason: 'READER_NOT_IDLE' };
      const cancel = await sql<{ uncertain: boolean; lease: Date | null }>`
        SELECT EXISTS(SELECT 1 FROM payment_operations o WHERE o.attempt_id=${id} AND o.kind='CANCEL_READER'
            AND EXISTS(SELECT 1 FROM payment_operation_sends s WHERE s.operation_id=o.id)
            AND NOT EXISTS(SELECT 1 FROM payment_operation_responses r WHERE r.operation_id=o.id GROUP BY r.operation_id
              HAVING count(DISTINCT r.result)=1 AND bool_and(r.result->>'kind'='READER' AND r.result->>'action'='IDLE'))) AS uncertain,
          (SELECT max(s.lease_until) FROM payment_operation_sends s JOIN payment_operations o ON o.id=s.operation_id
            WHERE o.attempt_id=${id} AND o.kind='CANCEL_READER') AS lease`.execute(trx);
      const pending = cancel.rows[0];
      const now = this.clock.now();
      const audit = (action: string, details: Record<string, unknown>) =>
        trx
          .insertInto('audit_logs')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            actor_employee_id: actor.employeeId,
            device_id: actor.deviceId,
            action,
            target_type: 'card_checkout',
            target_id: id,
            reason: null,
            details: JSON.stringify({
              attemptState: a.state,
              readerId: claim.reader_id,
              ...details,
            }),
            request_id: requestId,
          })
          .execute();
      if (cancelOp && pending?.uncertain && pending.lease !== null) {
        const stopped = await trx
          .insertInto('payment_operation_blocks')
          .values({ operation_id: cancelOp.id, reason: 'MANAGER_STOPPED', recorded_at: now })
          .onConflict((oc) => oc.doNothing())
          .executeTakeFirst();
        if (Number(stopped.numInsertedOrUpdatedRows ?? 0) > 0)
          await audit('CARD_READER_CANCEL_STOPPED', { operationId: cancelOp.id });
        const settled = new Date(pending.lease).getTime() + CANCEL_SETTLE_MS;
        if (proof.recorded_at.getTime() < settled)
          return {
            released: false,
            reason: 'CANCEL_IN_FLIGHT',
            retryAt: new Date(settled).toISOString(),
          };
      }
      await trx
        .insertInto('checkout_reader_releases')
        .values({
          attempt_id: id,
          location_id: locationId,
          observation_id: observationId,
          released_by: actor.employeeId,
          device_id: actor.deviceId,
          recorded_at: now,
        })
        .execute();
      await trx
        .updateTable('checkout_reader_claims')
        .set({ release_observation_id: observationId })
        .where('attempt_id', '=', id)
        .execute();
      await audit('CARD_READER_RELEASED', { observationId });
      return { released: true, reason: 'RELEASED' };
    });
  }
}

/** An unconfirmed reader cancel can no longer land this long after its last send's lease. */
const CANCEL_SETTLE_MS = 10 * 60_000;

export interface ReaderRelease {
  released: boolean;
  reason:
    | 'RELEASED'
    | 'NOT_HELD'
    | 'PAYMENT_OPEN'
    | 'READER_NOT_IDLE'
    | 'CANCEL_IN_FLIGHT'
    | 'PROVIDER_UNREACHABLE'
    | 'CONFIGURATION_REQUIRED';
  /** With CANCEL_IN_FLIGHT: when the release can succeed (the reader still idle then). */
  retryAt?: string;
}
