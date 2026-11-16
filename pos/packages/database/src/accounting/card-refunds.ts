import { createHash } from 'node:crypto';
import {
  CardRefundRequestSchema,
  CardRefundStatusSchema,
  OrderCardRefundsSchema,
  OrderSnapshotSchema,
  PaymentReservationSchema,
  RefundCommandSchema,
  RefundResultSchema,
  type CardRefundFailure,
  type CardRefundRequest,
  type CardRefundState,
  type CardRefundStatus,
  type OrderCardRefunds,
  type OrderEventBody,
  type ProviderBinding,
  type RefundCommand,
  type RefundResult,
} from '@cassidys/contracts';
import {
  add,
  applyOrderEvent,
  cents,
  subtract,
  ZERO,
  type Clock,
  type IdGen,
} from '@cassidys/domain';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OrderStore } from '../orders/store';
import { OutboxQueue } from '../outbox/queue';
import { LedgerStore } from './ledger';

type Trx = Transaction<Database>;
type Refund = Selectable<Database['card_refunds']>;
type Observation = Selectable<Database['card_refund_observations']>;

export class CardRefundError extends Error {
  constructor(
    readonly kind:
      | 'NOT_FOUND'
      | 'KEY_REUSED'
      | 'NOT_REFUNDABLE'
      | 'ORDER_UNAVAILABLE'
      | 'AMOUNT_EXCEEDS_REFUNDABLE'
      | 'APPROVAL_SPENT'
      | 'CONFIGURATION_REQUIRED'
      | 'RECEIPT_CONFLICT'
      | 'ISOLATION_REQUIRED',
  ) {
    super(kind);
    this.name = 'CardRefundError';
  }
}

/** Who asks, under which request identity, and the manager approval it spends (if any). */
export interface RefundAuthority {
  actor: { employeeId: string; deviceId: string };
  /** Hash of the device, employee and Idempotency-Key: a replay finds its refund. */
  key: string;
  /** Without one the caller already checked the actor holds REFUND. */
  approval?: { overrideId: string; sessionId: string; challenge: string };
}

/** The adapter version this hub would use for a payment's binding, or null (not refundable here). */
export type RefundAdapterFor = (binding: ProviderBinding) => string | null;

/** One claim step: what the hub may do next for a refund, decided under its lock. */
export type RefundClaim =
  | { state: 'SETTLED' }
  /** A saved receipt says more than the state shows: apply it. */
  | { state: 'APPLY' }
  /** A send is in its lease, or the window closed recently: try again later. */
  | { state: 'WAIT' }
  /** Stripe has it pending: read it by its id. */
  | { state: 'POLL'; command: RefundCommand; reference: string }
  /** The retry window closed with no receipt: search the payment's refunds for ours. */
  | { state: 'SEARCH'; command: RefundCommand }
  | {
      state: 'SEND';
      sendId: string;
      command: RefundCommand;
      validity: { sentAt: string; leaseUntil: string; retryBefore: string };
    };

/** Lease for one send; Stripe keeps idempotency keys 24 hours, the hub stops at 23. */
const LEASE_MS = 60_000;
const WINDOW_MS = 23 * 60 * 60 * 1000;
/** Search only this long after the last send's lease, so a late create has landed. */
const SEARCH_AFTER_MS = 10 * 60_000;
/** An open refund older than this is shown to a manager. */
const REVIEW_AFTER_MS = 15 * 60_000;
const HELD: readonly CardRefundState[] = ['REQUESTED', 'PENDING', 'SUCCEEDED'];

async function isolation(trx: Trx) {
  const result = await sql<{
    mode: string;
  }>`SELECT current_setting('transaction_isolation') AS mode`.execute(trx);
  if (result.rows[0]?.mode !== 'read committed') throw new CardRefundError('ISOLATION_REQUIRED');
}

/**
 * What the saved receipts prove, strongest first: a success is final for the hub (a later
 * Stripe failure is a manager exception, never an automatic reversal); a refusal or a
 * proven absence means nothing was returned.
 */
function proven(
  observations: readonly Observation[],
): { state: CardRefundState; failure: CardRefundFailure | null; reference: string | null } | null {
  const results = observations.map((o) => RefundResultSchema.parse(o.result));
  const refund = (state: string) =>
    results.find(
      (r): r is Extract<RefundResult, { kind: 'REFUND' }> =>
        r.kind === 'REFUND' && r.state === state,
    );
  const succeeded = refund('SUCCEEDED');
  if (succeeded) return { state: 'SUCCEEDED', failure: null, reference: succeeded.reference };
  const failed = refund('FAILED');
  if (failed) return { state: 'FAILED', failure: 'PROVIDER_FAILED', reference: failed.reference };
  const cancelled = refund('CANCELLED');
  if (cancelled) return { state: 'CANCELLED', failure: null, reference: cancelled.reference };
  const pending = refund('PENDING');
  if (pending) return { state: 'PENDING', failure: null, reference: pending.reference };
  if (results.some((r) => r.kind === 'REFUSED'))
    return { state: 'FAILED', failure: 'REFUSED', reference: null };
  if (results.some((r) => r.kind === 'ABSENT'))
    return { state: 'FAILED', failure: 'NOT_CREATED', reference: null };
  return null;
}

const TERMINAL: readonly CardRefundState[] = ['SUCCEEDED', 'FAILED', 'CANCELLED'];

/**
 * INTERNAL card refund journal (M6-T09). The caller authorizes staff (REFUND, or a manager
 * approval bound to this exact refund) and owns the provider adapter. No transaction spans
 * network I/O: a send is recorded before dispatch, every reply is saved before it changes
 * anything, and money is written once, from a saved Stripe success, in one transaction.
 */
export class CardRefundStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async request(
    locationId: string,
    raw: CardRefundRequest,
    authority: RefundAuthority,
    adapterFor: RefundAdapterFor,
  ): Promise<CardRefundStatus> {
    const input = CardRefundRequestSchema.parse(raw);
    const hash = createHash('sha256')
      .update(
        JSON.stringify({
          refundId: input.refundId,
          paymentId: input.paymentId,
          amountCents: input.amountCents,
          reason: input.reason,
          note: input.note ?? null,
          actor: authority.actor,
        }),
      )
      .digest('hex');
    return this.db.transaction().execute(async (trx) => {
      await isolation(trx);
      const head = await trx
        .selectFrom('payments')
        .select('order_id')
        .where('location_id', '=', locationId)
        .where('id', '=', input.paymentId)
        .executeTakeFirst();
      if (!head) throw new CardRefundError('NOT_FOUND');
      // Global lock order: the order, then the location, then the payment.
      const order = await trx
        .selectFrom('orders')
        .select('revision')
        .where('location_id', '=', locationId)
        .where('id', '=', head.order_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const prior = await trx
        .selectFrom('card_refunds')
        .selectAll()
        .where('location_id', '=', locationId)
        .where('request_key', '=', authority.key)
        .executeTakeFirst();
      if (prior) {
        if (prior.request_hash !== hash) throw new CardRefundError('KEY_REUSED');
        return this.view(trx, prior);
      }
      // The same refund asked again under a new request key (a reply lost, the cashier
      // pressed Refund again, or a manager approved it again): answer it, never a second one.
      const same = await trx
        .selectFrom('card_refunds')
        .selectAll()
        .where('id', '=', input.refundId)
        .executeTakeFirst();
      if (same) {
        if (same.location_id !== locationId || same.request_hash !== hash)
          throw new CardRefundError('KEY_REUSED');
        return this.view(trx, same);
      }
      const payment = await trx
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', input.paymentId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const revision = await trx
        .selectFrom('order_revisions')
        .select('snapshot')
        .where('order_id', '=', payment.order_id)
        .where('revision', '=', order.revision)
        .executeTakeFirstOrThrow();
      const snapshot = OrderSnapshotSchema.parse(revision.snapshot);
      if (
        snapshot.fulfillmentStatus === 'DRAFT' ||
        !['PAID', 'PARTIALLY_REFUNDED'].includes(snapshot.paymentStatus)
      )
        throw new CardRefundError('ORDER_UNAVAILABLE');
      if (
        payment.tender_type !== 'CARD_PRESENT' ||
        payment.attempt_id === null ||
        payment.provider_ref === null ||
        payment.provider_name !== 'stripe' ||
        payment.provider_environment !== 'TEST'
      )
        throw new CardRefundError('NOT_REFUNDABLE');
      const attempt = await trx
        .selectFrom('payment_attempts')
        .selectAll()
        .where('id', '=', payment.attempt_id)
        .executeTakeFirstOrThrow();
      if (attempt.state !== 'CAPTURED' || attempt.payment_id !== payment.id)
        throw new CardRefundError('NOT_REFUNDABLE');
      const intent = PaymentReservationSchema.parse(attempt.intent);
      const adapterVersion = adapterFor(intent.binding);
      if (adapterVersion === null) throw new CardRefundError('CONFIGURATION_REQUIRED');
      const held = await this.held(trx, payment.id);
      if (input.amountCents > subtract(cents(payment.amount_cents), held))
        throw new CardRefundError('AMOUNT_EXCEEDS_REFUNDABLE');
      const now = this.clock.now();
      let approvedBy = authority.actor.employeeId;
      if (authority.approval !== undefined) {
        const a = authority.approval;
        const used = await trx
          .updateTable('manager_overrides')
          .set({ consumed_at: now })
          .where('id', '=', a.overrideId)
          .where('location_id', '=', locationId)
          .where('permission', '=', 'REFUND')
          .where('requested_by_session_id', '=', a.sessionId)
          .where('challenge', '=', a.challenge)
          .where('consumed_at', 'is', null)
          .where('expires_at', '>', now)
          .returning('approved_by_employee_id')
          .executeTakeFirst();
        if (used === undefined) throw new CardRefundError('APPROVAL_SPENT');
        approvedBy = used.approved_by_employee_id;
        await trx
          .insertInto('audit_logs')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            actor_employee_id: approvedBy,
            device_id: authority.actor.deviceId,
            action: 'MANAGER_OVERRIDE_USED',
            target_type: 'card_refund',
            target_id: input.refundId,
            reason: null,
            details: JSON.stringify({ overrideId: a.overrideId, permission: 'REFUND' }),
            request_id: null,
          })
          .execute();
      }
      const command = RefundCommandSchema.parse({
        refundId: input.refundId,
        key: `refund:${input.refundId}`,
        adapterVersion,
        locationId,
        orderId: payment.order_id,
        paymentId: payment.id,
        paymentRef: payment.provider_ref,
        amountCents: input.amountCents,
        reason: input.reason,
        intent,
      });
      const row = await trx
        .insertInto('card_refunds')
        .values({
          id: input.refundId,
          location_id: locationId,
          order_id: payment.order_id,
          payment_id: payment.id,
          amount_cents: input.amountCents,
          reason: input.reason,
          note: input.note ?? null,
          request_key: authority.key,
          request_hash: hash,
          command: JSON.stringify(command),
          requested_by: authority.actor.employeeId,
          approved_by: approvedBy,
          override_id: authority.approval?.overrideId ?? null,
          device_id: authority.actor.deviceId,
          state: 'REQUESTED',
          failure: null,
          provider_refund_id: null,
          journal_id: null,
          order_revision: null,
          created_at: now,
          updated_at: now,
          resolved_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          actor_employee_id: authority.actor.employeeId,
          device_id: authority.actor.deviceId,
          action: 'CARD_REFUND_REQUESTED',
          target_type: 'card_refund',
          target_id: input.refundId,
          reason: input.note ?? null,
          details: JSON.stringify({
            orderId: payment.order_id,
            paymentId: payment.id,
            amountCents: input.amountCents,
            reason: input.reason,
            approvedBy,
          }),
          request_id: null,
        })
        .execute();
      await this.changed(trx, row, now);
      return this.view(trx, row);
    });
  }

  /** Decide the next step under the refund's lock; records a send before dispatch. */
  async claim(locationId: string, refundId: string): Promise<RefundClaim> {
    return this.db.transaction().execute(async (trx) => {
      await isolation(trx);
      const refund = await this.lock(trx, locationId, refundId);
      if (TERMINAL.includes(refund.state)) return { state: 'SETTLED' };
      const observations = await this.observations(trx, refundId);
      const known = proven(observations);
      if (known !== null && known.state !== refund.state) return { state: 'APPLY' };
      const command = RefundCommandSchema.parse(refund.command);
      if (refund.state === 'PENDING' && refund.provider_refund_id !== null)
        return { state: 'POLL', command, reference: refund.provider_refund_id };
      const now = this.clock.now();
      const last = await trx
        .selectFrom('card_refund_sends')
        .selectAll()
        .where('refund_id', '=', refundId)
        .orderBy('ordinal', 'desc')
        .limit(1)
        .executeTakeFirst();
      let blocked = await trx
        .selectFrom('card_refund_blocks')
        .select('recorded_at')
        .where('refund_id', '=', refundId)
        .executeTakeFirst();
      // The window runs from the first send. A refund that could not be sent for a whole
      // window (the hub's Stripe setup was wrong, the hub was off) expires too: it is never
      // sent days later, when nobody at the counter expects it any more.
      const retryBefore = last?.retry_before ?? new Date(refund.created_at.getTime() + WINDOW_MS);
      if (
        !blocked &&
        (now < refund.created_at || (last && now < last.sent_at) || now >= retryBefore)
      ) {
        await trx
          .insertInto('card_refund_blocks')
          .values({
            refund_id: refundId,
            reason: now >= retryBefore ? 'EXPIRED' : 'CLOCK_REGRESSION',
            recorded_at: now,
          })
          .execute();
        blocked = { recorded_at: now };
      }
      if (blocked) {
        // Never searched while a create could still be landing at Stripe: ten minutes after
        // the last send's lease, and ten minutes after the block itself (a hub clock that
        // jumped forward closes the window at once; the wait after it is real time).
        const lastLease = await trx
          .selectFrom('card_refund_sends')
          .select(({ fn }) => fn.max('lease_until').as('lease'))
          .where('refund_id', '=', refundId)
          .executeTakeFirst();
        const lease = lastLease?.lease ? new Date(lastLease.lease).getTime() : 0;
        const settled = Math.max(lease, new Date(blocked.recorded_at).getTime()) + SEARCH_AFTER_MS;
        return now.getTime() >= settled ? { state: 'SEARCH', command } : { state: 'WAIT' };
      }
      if (last && now < last.lease_until) return { state: 'WAIT' };
      const sendId = this.ids.next();
      // Stripe keeps the key 24 hours from the first request: the send window is 23.
      const sendBefore = last?.retry_before ?? new Date(now.getTime() + WINDOW_MS);
      const leaseUntil = new Date(Math.min(now.getTime() + LEASE_MS, sendBefore.getTime()));
      await trx
        .insertInto('card_refund_sends')
        .values({
          id: sendId,
          refund_id: refundId,
          ordinal: (last?.ordinal ?? 0) + 1,
          sent_at: now,
          lease_until: leaseUntil,
          retry_before: sendBefore,
        })
        .execute();
      return {
        state: 'SEND',
        sendId,
        command,
        validity: {
          sentAt: now.toISOString(),
          leaseUntil: leaseUntil.toISOString(),
          retryBefore: sendBefore.toISOString(),
        },
      };
    });
  }

  /**
   * Save a provider receipt: a send's reply (one per send; a late matching reply is kept, a
   * conflicting one refused) or a read. Changes no state by itself; apply() does.
   */
  async record(
    locationId: string,
    refundId: string,
    sendId: string | null,
    raw: RefundResult,
  ): Promise<void> {
    const result = RefundResultSchema.parse(raw);
    await this.db.transaction().execute(async (trx) => {
      await isolation(trx);
      await this.lock(trx, locationId, refundId);
      if (sendId !== null) {
        const send = await trx
          .selectFrom('card_refund_sends')
          .select('id')
          .where('id', '=', sendId)
          .where('refund_id', '=', refundId)
          .executeTakeFirst();
        if (!send) throw new CardRefundError('NOT_FOUND');
        const prior = await trx
          .selectFrom('card_refund_observations')
          .select('result')
          .where('send_id', '=', sendId)
          .executeTakeFirst();
        if (prior) {
          if (JSON.stringify(RefundResultSchema.parse(prior.result)) !== JSON.stringify(result))
            throw new CardRefundError('RECEIPT_CONFLICT');
          return;
        }
      } else {
        // A read that says what the last receipt already said adds nothing (a refund Stripe
        // keeps pending for days is read every minute).
        const latest = await trx
          .selectFrom('card_refund_observations')
          .select('result')
          .where('refund_id', '=', refundId)
          .orderBy('recorded_at', 'desc')
          .orderBy('id', 'desc')
          .limit(1)
          .executeTakeFirst();
        if (
          latest &&
          JSON.stringify(RefundResultSchema.parse(latest.result)) === JSON.stringify(result)
        )
          return;
      }
      await trx
        .insertInto('card_refund_observations')
        .values({
          id: this.ids.next(),
          refund_id: refundId,
          source: sendId === null ? 'POLL' : 'SEND',
          send_id: sendId,
          result: JSON.stringify(result),
          recorded_at: this.clock.now(),
        })
        .execute();
    });
  }

  /**
   * Move the refund to what its receipts prove. A Stripe success writes the money facts
   * exactly once: the journal, the order event and revision, the refund row, the outbox.
   * If that fails (an order the reducer refuses) everything rolls back and the receipt
   * stays saved for a manager: money Stripe returned is never silently dropped.
   */
  async apply(locationId: string, refundId: string): Promise<CardRefundStatus> {
    return this.db.transaction().execute(async (trx) => {
      await isolation(trx);
      const head = await trx
        .selectFrom('card_refunds')
        .select('order_id')
        .where('location_id', '=', locationId)
        .where('id', '=', refundId)
        .executeTakeFirst();
      if (!head) throw new CardRefundError('NOT_FOUND');
      const order = await trx
        .selectFrom('orders')
        .select('revision')
        .where('location_id', '=', locationId)
        .where('id', '=', head.order_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const refund = await this.lock(trx, locationId, refundId);
      if (TERMINAL.includes(refund.state)) return this.view(trx, refund);
      const known = proven(await this.observations(trx, refundId));
      if (known === null || known.state === refund.state) return this.view(trx, refund);
      const now = this.clock.now();
      if (known.state !== 'SUCCEEDED') {
        const row = await trx
          .updateTable('card_refunds')
          .set({
            state: known.state,
            failure: known.failure,
            provider_refund_id: known.reference ?? refund.provider_refund_id,
            updated_at: now,
            resolved_at: known.state === 'PENDING' ? null : now,
          })
          .where('id', '=', refundId)
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.changed(trx, row, now);
        return this.view(trx, row);
      }
      const revision = await trx
        .selectFrom('order_revisions')
        .select('snapshot')
        .where('order_id', '=', refund.order_id)
        .where('revision', '=', order.revision)
        .executeTakeFirstOrThrow();
      const snapshot = OrderSnapshotSchema.parse(revision.snapshot);
      const sums = await trx
        .selectFrom('payments')
        .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('captured'))
        .where('order_id', '=', refund.order_id)
        .executeTakeFirstOrThrow();
      const before = await trx
        .selectFrom('card_refunds')
        .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('refunded'))
        .where('order_id', '=', refund.order_id)
        .where('state', '=', 'SUCCEEDED')
        .executeTakeFirstOrThrow();
      const amount = cents(refund.amount_cents);
      const event: OrderEventBody = {
        type: 'OrderCardRefunded',
        refundId: refund.id,
        paymentId: refund.payment_id,
        amountCents: amount,
        refundedCents: add(cents(Number(before.refunded)), amount),
        capturedCents: cents(Number(sums.captured)),
      };
      const state = applyOrderEvent(
        {
          channel: snapshot.channel,
          cart: snapshot.cart,
          fulfillment: snapshot.fulfillment,
          fulfillmentStatus: snapshot.fulfillmentStatus,
          paymentStatus: snapshot.paymentStatus,
        },
        event,
      );
      const actor = { employeeId: refund.requested_by, deviceId: refund.device_id };
      const journal = await new LedgerStore(this.db, this.clock, this.ids).postInTransaction(
        trx,
        locationId,
        {
          sourceType: 'CARD_REFUNDED',
          sourceId: refund.id,
          reason: 'Stripe-confirmed card refund',
          postings: [
            { account: { kind: 'PROCESSOR_CLEARING' }, deltaCents: subtract(ZERO, amount) },
            { account: { kind: 'ORDER_CLEARING' }, deltaCents: amount },
          ],
        },
        { actor, key: `card-refund:${refund.id}` },
      );
      const orderRevision = snapshot.revision + 1;
      await new OrderStore(this.db, this.clock, this.ids).reviseInTransaction(
        trx,
        snapshot.id,
        snapshot.revision,
        {
          snapshot: {
            ...snapshot,
            revision: orderRevision,
            paymentStatus: state.paymentStatus,
            updatedAt: now.toISOString(),
          },
          events: [event],
          actor,
          occurredAt: now,
        },
      );
      const row = await trx
        .updateTable('card_refunds')
        .set({
          state: 'SUCCEEDED',
          provider_refund_id: known.reference,
          journal_id: journal.transactionId,
          order_revision: orderRevision,
          updated_at: now,
          resolved_at: now,
        })
        .where('id', '=', refundId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await OutboxQueue.enqueue(trx, {
        id: this.ids.next(),
        locationId,
        topic: `money.${locationId}`,
        eventType: 'card.refund-recorded',
        payload: { refundId, orderId: refund.order_id, orderRevision },
        availableAt: now,
      });
      await this.changed(trx, row, now);
      return this.view(trx, row);
    });
  }

  async status(locationId: string, refundId: string): Promise<CardRefundStatus | null> {
    const row = await this.db
      .selectFrom('card_refunds')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', refundId)
      .executeTakeFirst();
    return row ? this.view(this.db, row) : null;
  }

  /** An order's card payments with what is left to refund, and its refunds (newest first). */
  async forOrder(
    locationId: string,
    orderId: string,
    adapterFor: RefundAdapterFor,
  ): Promise<OrderCardRefunds> {
    const payments = await this.db
      .selectFrom('payments as p')
      .leftJoin('payment_attempts as a', 'a.id', 'p.attempt_id')
      .select([
        'p.id',
        'p.amount_cents',
        'p.tip_cents',
        'p.captured_at',
        'p.provider_name',
        'p.provider_environment',
        'p.provider_ref',
        'a.intent',
        'a.state as attempt_state',
      ])
      .where('p.location_id', '=', locationId)
      .where('p.order_id', '=', orderId)
      .where('p.tender_type', '=', 'CARD_PRESENT')
      .orderBy('p.captured_at')
      .orderBy('p.id')
      .execute();
    const refunds = await this.db
      .selectFrom('card_refunds')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('order_id', '=', orderId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    return OrderCardRefundsSchema.parse({
      orderId,
      payments: payments.map((p) => {
        const mine = refunds.filter((r) => r.payment_id === p.id);
        const refunded = mine
          .filter((r) => r.state === 'SUCCEEDED')
          .reduce((s, r) => s + r.amount_cents, 0);
        const held = mine
          .filter((r) => r.state === 'REQUESTED' || r.state === 'PENDING')
          .reduce((s, r) => s + r.amount_cents, 0);
        const intent = PaymentReservationSchema.safeParse(p.intent);
        const refundable =
          p.provider_name === 'stripe' &&
          p.provider_environment === 'TEST' &&
          p.provider_ref !== null &&
          p.attempt_state === 'CAPTURED' &&
          intent.success &&
          adapterFor(intent.data.binding) !== null;
        return {
          paymentId: p.id,
          amountCents: p.amount_cents,
          tipCents: p.tip_cents,
          capturedAt: new Date(p.captured_at).toISOString(),
          refundedCents: refunded,
          heldCents: held,
          refundableCents: refundable ? p.amount_cents - refunded - held : 0,
          refundable,
        };
      }),
      refunds: await Promise.all(refunds.map((r) => this.view(this.db, r))),
    });
  }

  /** Refunds still open (REQUESTED or PENDING), ascending ids after `after`, for recovery. */
  async pending(locationId: string, limit: number, after?: string): Promise<string[]> {
    let q = this.db
      .selectFrom('card_refunds')
      .select('id')
      .where('location_id', '=', locationId)
      .where('state', 'in', ['REQUESTED', 'PENDING']);
    if (after !== undefined) q = q.where('id', '>', after);
    return (await q.orderBy('id').limit(limit).execute()).map((r) => r.id);
  }

  /** For the manager's Card payments list: open refunds, and those that failed today. */
  async attention(locationId: string): Promise<CardRefundStatus[]> {
    const since = new Date(this.clock.now().getTime() - 24 * 60 * 60 * 1000);
    const rows = await this.db
      .selectFrom('card_refunds')
      .selectAll()
      .where('location_id', '=', locationId)
      .where((eb) =>
        eb.or([
          eb('state', 'in', ['REQUESTED', 'PENDING']),
          eb.and([eb('state', '=', 'FAILED'), eb('resolved_at', '>=', since)]),
        ]),
      )
      .orderBy('created_at')
      .limit(100)
      .execute();
    return Promise.all(rows.map((r) => this.view(this.db, r)));
  }

  private async held(trx: Trx, paymentId: string) {
    const row = await trx
      .selectFrom('card_refunds')
      .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('held'))
      .where('payment_id', '=', paymentId)
      .where('state', 'in', [...HELD])
      .executeTakeFirstOrThrow();
    return cents(Number(row.held));
  }

  private async lock(trx: Trx, locationId: string, refundId: string) {
    const row = await trx
      .selectFrom('card_refunds')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', refundId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new CardRefundError('NOT_FOUND');
    return row;
  }

  private observations(db: Trx | Db, refundId: string) {
    return db
      .selectFrom('card_refund_observations')
      .selectAll()
      .where('refund_id', '=', refundId)
      .orderBy('recorded_at')
      .orderBy('id')
      .execute();
  }

  private async changed(trx: Trx, row: Refund, now: Date) {
    await OutboxQueue.enqueue(trx, {
      id: this.ids.next(),
      locationId: row.location_id,
      topic: `money.${row.location_id}`,
      eventType: 'card.refund-changed',
      payload: { refundId: row.id, orderId: row.order_id, state: row.state },
      availableAt: now,
    });
  }

  private async view(db: Trx | Db, row: Refund): Promise<CardRefundStatus> {
    const people = await db
      .selectFrom('employees')
      .select(['id', 'display_name'])
      .where('id', 'in', [row.requested_by, row.approved_by])
      .execute();
    const name = (id: string) => people.find((p) => p.id === id)?.display_name ?? 'Unknown';
    const blocked = await db
      .selectFrom('card_refund_blocks')
      .select('refund_id')
      .where('refund_id', '=', row.id)
      .executeTakeFirst();
    const known = proven(await this.observations(db, row.id));
    const order = await db
      .selectFrom('orders')
      .select('display_number')
      .where('id', '=', row.order_id)
      .executeTakeFirst();
    const open = row.state === 'REQUESTED' || row.state === 'PENDING';
    const stale = open && this.clock.now().getTime() - row.created_at.getTime() >= REVIEW_AFTER_MS;
    return CardRefundStatusSchema.parse({
      refundId: row.id,
      orderId: row.order_id,
      displayNumber: order?.display_number ?? null,
      paymentId: row.payment_id,
      amountCents: row.amount_cents,
      reason: row.reason,
      note: row.note,
      state: row.state,
      failure: row.failure,
      // A closed window, an open refund past its time, or a receipt the state does not show.
      needsReview:
        (open && blocked !== undefined) || stale || (known !== null && known.state !== row.state),
      moneyReturned: row.state === 'SUCCEEDED' || known?.state === 'SUCCEEDED',
      requestedBy: { employeeId: row.requested_by, name: name(row.requested_by) },
      approvedBy: { employeeId: row.approved_by, name: name(row.approved_by) },
      requestedAt: row.created_at.toISOString(),
      resolvedAt: row.resolved_at === null ? null : row.resolved_at.toISOString(),
    });
  }
}
