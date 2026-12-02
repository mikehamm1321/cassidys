import { createHash } from 'node:crypto';
import {
  CancelledAttemptProofSchema,
  PaymentReservationSchema,
  ProviderBindingSchema,
  ReservationContextSchema,
  type ConfirmedCardCapture,
  type PaymentReservation,
  type ProviderBinding,
} from '@cassidys/contracts';
import { cents, type Clock, type IdGen } from '@cassidys/domain';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OutboxQueue } from '../outbox/queue';
import { CashError } from './cash-errors';

type Attempt = Selectable<Database['payment_attempts']>;
type Trx = Transaction<Database>;
export class PaymentAttemptError extends Error {
  constructor(
    readonly kind:
      | 'FORBIDDEN'
      | 'ISOLATION_REQUIRED'
      | 'NOT_FOUND'
      | 'KEY_REUSED'
      | 'CONFLICT'
      | 'ORDER_UNAVAILABLE'
      | 'AMOUNT_EXCEEDS_DUE',
  ) {
    super(kind);
  }
}
async function assertReservationIsolation(trx: Trx) {
  const result = await sql<{
    isolation: string;
  }>`SELECT current_setting('transaction_isolation') AS isolation`.execute(trx);
  if (result.rows[0]?.isolation !== 'read committed')
    throw new PaymentAttemptError('ISOLATION_REQUIRED');
}
export async function rejectUnlinkedReservedSource(trx: Trx, fact: ConfirmedCardCapture) {
  if (fact.attemptId || !fact.providerScope) return;
  const found = await trx
    .selectFrom('payment_attempts')
    .select('id')
    .where('provider_name', '=', fact.providerScope.provider)
    .where('provider_environment', '=', fact.providerScope.environment)
    .where('provider_account_id', '=', fact.providerAccountId)
    .where('provider_ref', '=', fact.providerRef)
    .executeTakeFirst();
  if (found) throw new CashError('KEY_REUSED');
}
/** Caller holds the order lock. No network or authority decision in this helper. */
export async function reservedBase(trx: Trx, orderId: string, excludingAttempt?: string) {
  let q = trx
    .selectFrom('payment_attempts')
    .select(sql<string>`COALESCE(sum(base_cents),0)::text`.as('reserved'))
    .where('order_id', '=', orderId)
    .where('state', '=', 'RESERVED');
  if (excludingAttempt) q = q.where('id', '!=', excludingAttempt);
  return cents(Number((await q.executeTakeFirstOrThrow()).reserved));
}
function bindingMatches(a: Attempt, binding: ProviderBinding) {
  return (
    JSON.stringify(PaymentReservationSchema.parse(a.intent).binding) ===
    JSON.stringify(ProviderBindingSchema.parse(binding))
  );
}
export async function matchingCaptureAttempt(
  trx: Trx,
  locationId: string,
  fact: ConfirmedCardCapture,
) {
  if (!fact.attemptId) return null;
  const a = await trx
    .selectFrom('payment_attempts')
    .selectAll()
    .where('id', '=', fact.attemptId)
    .where('location_id', '=', locationId)
    .where('order_id', '=', fact.orderId)
    .forUpdate()
    .executeTakeFirst();
  if (
    a?.state !== 'RESERVED' ||
    a.provider_ref !== fact.providerRef ||
    a.base_cents !== fact.amountCents ||
    a.tip_cents !== fact.tipCents ||
    a.provider_account_id !== fact.providerAccountId ||
    a.provider_name !== fact.providerScope?.provider ||
    a.provider_environment !== fact.providerScope.environment ||
    PaymentReservationSchema.parse(a.intent).expectedRevision !== fact.expectedRevision
  )
    throw new CashError('KEY_REUSED');
  return a;
}
export async function advanceAttempt(
  trx: Trx,
  a: Attempt,
  state: Attempt['state'],
  reference: string | null,
  paymentId: string | null,
  type: Database['payment_attempt_events']['type'],
  clock: Clock,
  ids: IdGen,
) {
  const version = a.version + 1,
    now = clock.now();
  await trx
    .updateTable('payment_attempts')
    .set({ state, provider_ref: reference, payment_id: paymentId, version, updated_at: now })
    .where('id', '=', a.id)
    .execute();
  await appendAttemptEvent(
    trx,
    { ...a, state, provider_ref: reference, payment_id: paymentId, version, updated_at: now },
    type,
    clock,
    ids,
  );
}
async function appendAttemptEvent(
  trx: Trx,
  a: Attempt,
  type: Database['payment_attempt_events']['type'],
  clock: Clock,
  ids: IdGen,
) {
  await trx
    .insertInto('payment_attempt_events')
    .values({
      id: ids.next(),
      location_id: a.location_id,
      attempt_id: a.id,
      version: a.version,
      event_key: type,
      type,
      payload: JSON.stringify({
        state: a.state,
        reference: a.provider_ref,
        paymentId: a.payment_id,
      }),
      recorded_at: a.updated_at,
    })
    .execute();
  await OutboxQueue.enqueue(trx, {
    id: ids.next(),
    locationId: a.location_id,
    topic: `money.${a.location_id}`,
    eventType: 'payment.attempt-changed',
    payload: { attemptId: a.id, orderId: a.order_id, version: a.version },
    availableAt: clock.now(),
  });
}
function view(a: Attempt) {
  return {
    intent: PaymentReservationSchema.parse(a.intent),
    state: a.state,
    version: a.version,
    reference: a.provider_ref,
    paymentId: a.payment_id,
  };
}
/** Internal hub store. No provider call may precede this reservation and durable operation prepare. */
export class PaymentAttemptStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}
  async reserve(
    locationId: string,
    raw: unknown,
    rawContext: unknown,
  ): Promise<PaymentReservation> {
    const context = ReservationContextSchema.parse(rawContext);
    if (!context.canCollect) throw new PaymentAttemptError('FORBIDDEN');
    const intent = PaymentReservationSchema.parse(raw);
    const hash = createHash('sha256')
      .update(JSON.stringify({ intent, actor: context.actor }))
      .digest('hex');
    return this.db.transaction().execute(async (trx) => {
      await assertReservationIsolation(trx);
      const order = await trx
        .selectFrom('orders')
        .select(['id', 'revision', 'total_cents', 'fulfillment_status', 'payment_status'])
        .where('id', '=', intent.orderId)
        .where('location_id', '=', locationId)
        .forUpdate()
        .executeTakeFirst();
      if (!order) throw new PaymentAttemptError('NOT_FOUND');
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const prior = await trx
        .selectFrom('payment_attempts')
        .selectAll()
        .where('location_id', '=', locationId)
        .where('request_key', '=', context.key)
        .executeTakeFirst();
      if (prior) {
        if (prior.request_hash !== hash) throw new PaymentAttemptError('KEY_REUSED');
        return PaymentReservationSchema.parse(prior.intent);
      }
      if (
        await trx
          .selectFrom('payment_attempts')
          .select('id')
          .where('id', '=', intent.attemptId)
          .executeTakeFirst()
      )
        throw new PaymentAttemptError('KEY_REUSED');
      if (order.revision !== intent.expectedRevision) throw new PaymentAttemptError('CONFLICT');
      if (
        order.total_cents === null ||
        ['DRAFT', 'CANCELLED', 'COMPLETED'].includes(order.fulfillment_status) ||
        !['UNPAID', 'PARTIALLY_PAID'].includes(order.payment_status)
      )
        throw new PaymentAttemptError('ORDER_UNAVAILABLE');
      const paid = await trx
        .selectFrom('payments')
        .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('paid'))
        .where('order_id', '=', order.id)
        .executeTakeFirstOrThrow();
      if (
        intent.baseCents >
        order.total_cents - Number(paid.paid) - (await reservedBase(trx, order.id))
      )
        throw new PaymentAttemptError('AMOUNT_EXCEEDS_DUE');
      const now = this.clock.now();
      const a = await trx
        .insertInto('payment_attempts')
        .values({
          id: intent.attemptId,
          location_id: locationId,
          order_id: intent.orderId,
          request_key: context.key,
          request_hash: hash,
          intent: JSON.stringify(intent),
          actor: JSON.stringify(context.actor),
          base_cents: intent.baseCents,
          tip_cents: intent.tipCents,
          provider_name: intent.binding.provider,
          provider_environment: intent.binding.environment,
          provider_account_id: intent.binding.accountId,
          state: 'RESERVED',
          version: 1,
          provider_ref: null,
          payment_id: null,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await appendAttemptEvent(trx, a, 'RESERVED', this.clock, this.ids);
      return intent;
    });
  }
  /**
   * The order's balance due for a new card attempt: saved quote total minus payments and
   * unresolved reservations, at the current revision. Display/route helper; reserve()
   * re-checks the same rule under the order lock.
   */
  async due(locationId: string, orderId: string): Promise<{ revision: number; dueCents: number }> {
    const order = await this.db
      .selectFrom('orders')
      .select(['id', 'revision', 'total_cents'])
      .where('id', '=', orderId)
      .where('location_id', '=', locationId)
      .executeTakeFirst();
    if (!order) throw new PaymentAttemptError('NOT_FOUND');
    if (order.total_cents === null) throw new PaymentAttemptError('ORDER_UNAVAILABLE');
    const paid = await this.db
      .selectFrom('payments')
      .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('paid'))
      .where('order_id', '=', orderId)
      .executeTakeFirstOrThrow();
    const reserved = await this.db
      .selectFrom('payment_attempts')
      .select(sql<string>`COALESCE(sum(base_cents),0)::text`.as('reserved'))
      .where('order_id', '=', orderId)
      .where('state', '=', 'RESERVED')
      .executeTakeFirstOrThrow();
    return {
      revision: order.revision,
      dueCents: Math.max(0, order.total_cents - Number(paid.paid) - Number(reserved.reserved)),
    };
  }
  async get(locationId: string, id: string) {
    const a = await this.db
      .selectFrom('payment_attempts')
      .selectAll()
      .where('id', '=', id)
      .where('location_id', '=', locationId)
      .executeTakeFirst();
    return a ? view(a) : null;
  }
  private async lock(trx: Trx, locationId: string, id: string) {
    await assertReservationIsolation(trx);
    const found = await trx
      .selectFrom('payment_attempts')
      .select('order_id')
      .where('id', '=', id)
      .where('location_id', '=', locationId)
      .executeTakeFirst();
    if (!found) throw new PaymentAttemptError('NOT_FOUND');
    await trx
      .selectFrom('orders')
      .select('id')
      .where('id', '=', found.order_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    await trx
      .selectFrom('locations')
      .select('id')
      .where('id', '=', locationId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    return trx
      .selectFrom('payment_attempts')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirstOrThrow();
  }
  /** Trusted adapter only, after authenticating/matching provider response to the saved intent. */
  async bindReference(locationId: string, id: string, rawBinding: unknown, reference: string) {
    const binding = ProviderBindingSchema.parse(rawBinding);
    if (!reference.trim() || reference.trim() !== reference || reference.length > 128)
      throw new PaymentAttemptError('KEY_REUSED');
    return this.db.transaction().execute(async (trx) => {
      const a = await this.lock(trx, locationId, id);
      if (!bindingMatches(a, binding) || (a.provider_ref !== null && a.provider_ref !== reference))
        throw new PaymentAttemptError('KEY_REUSED');
      if (a.provider_ref === reference) return;
      if (a.state !== 'RESERVED') throw new PaymentAttemptError('CONFLICT');
      await advanceAttempt(
        trx,
        a,
        'RESERVED',
        reference,
        null,
        'REFERENCE_BOUND',
        this.clock,
        this.ids,
      );
    });
  }
  /**
   * M6-T10b: release a reservation whose payment never reached the reader. No intent
   * reference is known and no presentation was ever prepared, so no card can have paid
   * through this attempt (an intent Stripe may have created from a lost first request stays
   * unpresented for good: nothing is sent for a cancelled attempt). Staff asked to cancel.
   */
  async releaseUnpresented(locationId: string, id: string) {
    return this.db.transaction().execute(async (trx) => {
      const a = await this.lock(trx, locationId, id);
      if (a.state === 'CANCELLED' && a.provider_ref === null) return;
      const presented = await trx
        .selectFrom('payment_operations')
        .select('id')
        .where('attempt_id', '=', id)
        .where('kind', '=', 'PROCESS')
        .executeTakeFirst();
      if (a.state !== 'RESERVED' || a.provider_ref !== null || presented)
        throw new PaymentAttemptError('CONFLICT');
      await advanceAttempt(trx, a, 'CANCELLED', null, null, 'CANCELLED', this.clock, this.ids);
    });
  }
  /** Trusted authenticated CANCELLED intent observation only; a timeout/reader cancel is not proof. */
  async releaseCancelled(locationId: string, id: string, rawProof: unknown) {
    const proof = CancelledAttemptProofSchema.parse(rawProof);
    return this.db.transaction().execute(async (trx) => {
      const a = await this.lock(trx, locationId, id);
      if (!bindingMatches(a, proof.binding) || a.provider_ref !== proof.reference)
        throw new PaymentAttemptError('KEY_REUSED');
      if (a.state === 'CANCELLED') return;
      if (a.state !== 'RESERVED') throw new PaymentAttemptError('CONFLICT');
      await advanceAttempt(
        trx,
        a,
        'CANCELLED',
        proof.reference,
        null,
        'CANCELLED',
        this.clock,
        this.ids,
      );
    });
  }
}
