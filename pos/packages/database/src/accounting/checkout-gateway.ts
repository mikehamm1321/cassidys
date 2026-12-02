import {
  CheckoutStatusSchema,
  PaymentOperationCommandSchema,
  PaymentOperationResultSchema,
  ReservationContextSchema,
  type CheckoutStatus,
  type PaymentOperationResult,
  type ProviderBinding,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { PaymentOperationTransport } from '@cassidys/payments';
import { sql } from 'kysely';
import type { Db } from '../db';
import { PaymentAttemptStore } from './payment-attempts';
import { PaymentOperationStore } from './payment-operations';
import {
  CheckoutRecoveryStore,
  CheckoutRecoveryError,
  type ReaderRelease,
} from './checkout-recovery';
interface Adapter {
  adapterVersion: string;
  transport: PaymentOperationTransport;
}
class ConfigurationRequired extends Error {}
type Attempt = NonNullable<Awaited<ReturnType<PaymentAttemptStore['get']>>>;
type OperationKind = 'CREATE' | 'PROCESS' | 'CAPTURE' | 'CANCEL_READER' | 'CANCEL_INTENT';
/** One gateway step: what the hub knows after acting on durable facts and fresh evidence. */
export interface CheckoutStep {
  attemptId: string;
  state: string;
  readerReleased?: boolean;
}
type Proof =
  | { kind: 'STEP'; step: CheckoutStep }
  | { kind: 'EVIDENCE'; reader: string | null; intent: string | null };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Attempt ids arrive from routes in any case; keys and lookups use the canonical lowercase form. */
function attemptId(raw: string): string {
  if (!UUID.test(raw)) throw new CheckoutRecoveryError('NOT_FOUND');
  return raw.toLowerCase();
}
/** What a refused presentation-request insert means for the cashier's retry. */
export type RetryRefusal =
  /** Same key saved (this request caused the retry) or another terminal won (23505). */
  | 'DUPLICATE'
  /** Someone already moved to the next generation (CP004). */
  | 'NOT_NEXT_GENERATION'
  /** The previous presentation's receipts disagree: reconcile, never retry (CP002). */
  | 'UNRESOLVED'
  /** Attempt no longer open: reserved, uncancelled, nothing captured (CP001). */
  | 'CLOSED'
  /** Evidence became stale between our read and the insert (CP003): read again once. */
  | 'STALE_EVIDENCE'
  /** Anything else (isolation misconfiguration, outage): not ours to interpret. */
  | 'RETHROW';
/** Map a PostgreSQL error from the request insert by its SQLSTATE (trigger codes CP001–CP004). */
export function retryRefusal(error: unknown): RetryRefusal {
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case '23505':
      return 'DUPLICATE';
    case 'CP004':
      return 'NOT_NEXT_GENERATION';
    case 'CP002':
      return 'UNRESOLVED';
    case 'CP001':
      return 'CLOSED';
    case 'CP003':
      return 'STALE_EVIDENCE';
    default:
      return 'RETHROW';
  }
}
/** Internal workflow, not an HTTP authorization boundary. Background recovery uses
 * original authorized intent; start/cancel/retry callers must supply current authority. */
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
  /** Operation key for one kind; PROCESS has one key per presentation generation. */
  private key(id: string, kind: OperationKind, generation = 1) {
    return `${id}:${kind}:${kind === 'PROCESS' ? generation : 1}`;
  }
  /** Current presentation generation: 1 plus every staff-authorized retry request. */
  private async generation(id: string) {
    const row = await this.db
      .selectFrom('checkout_presentation_requests')
      .select(({ fn }) => fn.max<number | null>('generation').as('g'))
      .where('attempt_id', '=', id)
      .executeTakeFirst();
    return row?.g ?? 1;
  }
  /** Whether this generation's PROCESS has a recorded reader acknowledgement. */
  private async presented(id: string, generation: number) {
    return Boolean(
      await this.db
        .selectFrom('payment_operations as o')
        .innerJoin('payment_operation_responses as r', 'r.operation_id', 'o.id')
        .select('o.id')
        .where('o.attempt_id', '=', id)
        .where('o.operation_key', '=', this.key(id, 'PROCESS', generation))
        .executeTakeFirst(),
    );
  }
  /** Read the intent and save it, stamped with the cursor taken before the read began. */
  private async readIntent(locationId: string, a: Attempt, adapter: Adapter) {
    const id = a.intent.attemptId;
    const after = await this.recovery.cursor(locationId, id);
    const result = await adapter.transport.observeIntent(this.context(locationId, a, adapter));
    const row = await this.recovery.observe(
      locationId,
      id,
      `poll:${this.ids.next()}`,
      result,
      undefined,
      after,
    );
    return { result, row };
  }
  /** Read the reader and save it, stamped with the cursor taken before the read began. */
  private async readReader(locationId: string, a: Attempt, adapter: Adapter) {
    const id = a.intent.attemptId;
    const after = await this.recovery.cursor(locationId, id);
    const result = await adapter.transport.observeReader(this.context(locationId, a, adapter));
    const row = await this.recovery.observe(
      locationId,
      id,
      `reader:${this.ids.next()}`,
      result,
      undefined,
      after,
    );
    return { result, row };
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
  async cancel(locationId: string, rawId: string, context: unknown) {
    const id = attemptId(rawId);
    await this.recovery.requestCancel(locationId, id, context);
    return this.advance(locationId, id);
  }
  /**
   * Explicit staff request to present the card again on the SAME intent after a
   * decline (PAYMENTS_SPEC: "only after reconciliation and explicit staff action").
   * `seenGeneration` is the generation the cashier was looking at (status().generation):
   * a slow request cannot approve a later decline nobody saw. Proof is gathered fresh:
   * the previous presentation must have its acknowledgement (a lost one is recovered with
   * its original key), and reads that began after it must show the intent still waiting
   * for a payment method and the reader reporting the decline. The database trigger
   * re-checks the same proof. Without it nothing is presented; recovery acts on what was
   * observed instead (a late approval is booked, a wait is reported).
   */
  async retryPresentation(
    locationId: string,
    rawId: string,
    rawContext: unknown,
    seenGeneration: number,
  ): Promise<CheckoutStep & { retried: boolean }> {
    const id = attemptId(rawId);
    const context = ReservationContextSchema.parse(rawContext);
    if (!context.canCollect) throw new CheckoutRecoveryError('FORBIDDEN');
    if (!Number.isSafeInteger(seenGeneration) || seenGeneration < 1)
      throw new CheckoutRecoveryError('NOT_DECLINED');
    if (await this.requestSaved(locationId, id, context))
      return { ...(await this.advance(locationId, id)), retried: true };
    const a = await this.attempts.get(locationId, id);
    if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
    if (
      a.state !== 'RESERVED' ||
      !a.reference ||
      (await this.recovery.cancelRequested(locationId, id))
    )
      throw new CheckoutRecoveryError('NOT_DECLINED');
    const adapter = await this.adapterFor(a);
    if (!adapter) return { attemptId: id, state: 'CONFIGURATION_REQUIRED', retried: false };
    // Someone already retried what this cashier saw (possibly this same request, sent
    // twice): report the current state and present nothing more.
    if ((await this.generation(id)) !== seenGeneration)
      return {
        ...(await this.advance(locationId, id)),
        retried: await this.requestSaved(locationId, id, context),
      };
    // This call presents nothing: say where things stand, and whether this same request
    // caused the retry after all. The same press can arrive twice at one moment; its twin
    // may have saved the request and presented again while this copy was still reading
    // (R-91: the slower copy answered "not retried" for a retry its own press caused).
    const nothingPresented = async (step: CheckoutStep) => ({
      ...step,
      retried: await this.requestSaved(locationId, id, context),
    });
    // A background poll may record a newer reading between our read and the insert;
    // gather fresh evidence once more before giving up.
    for (let round = 0; round < 2; round += 1) {
      const proof = await this.declineProof(locationId, id, adapter, seenGeneration);
      if (proof.kind === 'STEP') return nothingPresented(proof.step);
      if (proof.reader === null || proof.intent === null)
        return nothingPresented(await this.advance(locationId, id));
      try {
        await this.db
          .insertInto('checkout_presentation_requests')
          .values({
            attempt_id: id,
            location_id: locationId,
            generation: seenGeneration + 1,
            request_key: context.key,
            actor: JSON.stringify(context.actor),
            reader_observation_id: proof.reader,
            intent_observation_id: proof.intent,
            recorded_at: this.clock.now(),
          })
          .execute();
        return { ...(await this.advance(locationId, id)), retried: true };
      } catch (error) {
        switch (retryRefusal(error)) {
          // Both mean someone's request for this generation is already saved.
          case 'DUPLICATE':
          case 'NOT_NEXT_GENERATION':
            return nothingPresented(await this.advance(locationId, id));
          case 'UNRESOLVED':
            return nothingPresented({ attemptId: id, state: 'EXCEPTION' });
          case 'CLOSED':
            throw new CheckoutRecoveryError('NOT_DECLINED');
          case 'STALE_EVIDENCE':
            continue;
          case 'RETHROW':
            throw error;
        }
      }
    }
    throw new CheckoutRecoveryError('NOT_DECLINED');
  }
  /** True when this exact request (key and actor) was already saved for this attempt. */
  private async requestSaved(
    locationId: string,
    id: string,
    context: { key: string; actor: { employeeId: string; deviceId: string } },
  ) {
    const prior = await this.db
      .selectFrom('checkout_presentation_requests')
      .select(['attempt_id', 'actor'])
      .where('location_id', '=', locationId)
      .where('request_key', '=', context.key)
      .executeTakeFirst();
    if (!prior) return false;
    // jsonb reorders keys, so compare the identities field by field.
    const saved = prior.actor as { employeeId?: unknown; deviceId?: unknown };
    if (
      prior.attempt_id !== id ||
      saved.employeeId !== context.actor.employeeId ||
      saved.deviceId !== context.actor.deviceId
    )
      throw new CheckoutRecoveryError('KEY_REUSED');
    return true;
  }
  /** Fresh decline evidence for `generation`, or the step to report instead. Never presents. */
  private async declineProof(
    locationId: string,
    id: string,
    adapter: Adapter,
    generation: number,
  ): Promise<Proof> {
    try {
      let a = await this.attempts.get(locationId, id);
      if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
      if (await this.replayReceipts(locationId, a))
        return { kind: 'STEP', step: { attemptId: id, state: 'EXCEPTION' } };
      if (!(await this.recovery.acquireReader(locationId, id)))
        return { kind: 'STEP', step: { attemptId: id, state: 'READER_BUSY' } };
      const presentation = await this.db
        .selectFrom('payment_operations')
        .select('id')
        .where('attempt_id', '=', id)
        .where('operation_key', '=', this.key(id, 'PROCESS', generation))
        .executeTakeFirst();
      // Nothing was presented in this generation: there is no decline to retry.
      if (!presentation) throw new CheckoutRecoveryError('NOT_DECLINED');
      // Recover a lost acknowledgement with the ORIGINAL key (Stripe replays its reply).
      if (!(await this.run(locationId, a, adapter, 'PROCESS', generation)))
        return { kind: 'STEP', step: { attemptId: id, state: 'UNKNOWN' } };
      a = await this.attempts.get(locationId, id);
      if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
      const intent = await this.readIntent(locationId, a, adapter);
      const reader = await this.readReader(locationId, a, adapter);
      const declined =
        intent.result.kind === 'INTENT' &&
        intent.result.state === 'PENDING' &&
        reader.result.kind === 'READER' &&
        reader.result.failure === 'DECLINED';
      return declined
        ? { kind: 'EVIDENCE', reader: reader.row.id, intent: intent.row.id }
        : { kind: 'EVIDENCE', reader: null, intent: null };
    } catch (error) {
      if (error instanceof CheckoutRecoveryError) throw error;
      if (error instanceof ConfigurationRequired)
        return { kind: 'STEP', step: { attemptId: id, state: 'CONFIGURATION_REQUIRED' } };
      // No request, release or made-up failure after a transport/DB interruption.
      return { kind: 'STEP', step: { attemptId: id, state: 'UNKNOWN' } };
    }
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
    kind: OperationKind,
    generation = 1,
  ) {
    const key = this.key(a.intent.attemptId, kind, generation);
    const existing = await this.db
      .selectFrom('payment_operations')
      .select(['id', 'command'])
      .where('attempt_id', '=', a.intent.attemptId)
      .where('operation_key', '=', key)
      .executeTakeFirst();
    const op = existing
      ? { id: existing.id, command: PaymentOperationCommandSchema.parse(existing.command) }
      : await this.operations.prepare(locationId, {
          attemptId: a.intent.attemptId,
          kind,
          key,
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
  private async finish(
    locationId: string,
    id: string,
    state: 'CAPTURED' | 'CANCELLED',
  ): Promise<CheckoutStep> {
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
        const proof = await this.readReader(locationId, a, adapter);
        released = await this.recovery.releaseReader(locationId, id, proof.row.id);
      } catch {
        /* Payment truth survives reader/network failure; durable ownership stays held. */
      }
    }
    return { attemptId: id, state, readerReleased: released };
  }
  private async terminal(
    locationId: string,
    a: Attempt,
    result: PaymentOperationResult,
  ): Promise<CheckoutStep | null> {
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
  /**
   * One recovery step on the saved, already-authorized intent: replay receipts, book
   * captured evidence, finish a requested cancellation, create the intent and send the
   * CURRENT generation's presentation if it was never sent, capture an authorization.
   * A decline of the current generation is final until staff retry or cancel.
   */
  async advance(locationId: string, rawId: string): Promise<CheckoutStep> {
    const id = attemptId(rawId);
    let a = await this.attempts.get(locationId, id);
    if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
    // Cancelled before anything reached the reader, with no intent known (M6-T10b): nothing
    // to replay and nothing held. A late answer to its first request has nothing to bind to.
    if (a.state === 'CANCELLED' && !a.reference)
      return { attemptId: id, state: 'CANCELLED', readerReleased: true };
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
      let cancelRequested = await this.recovery.cancelRequested(locationId, id);
      // Conflicting receipts stop everything except a cancel staff asked for: Stripe refuses
      // to cancel a captured intent, and a capture read on the way is booked, so cancelling
      // stays safe and the payment cannot stay stuck (M6-T10b).
      if (conflictingReceipt && !cancelRequested) return { attemptId: id, state: 'EXCEPTION' };
      a = await this.attempts.get(locationId, id);
      if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
      // A cancel of a payment that was never sent to the reader, and does not hold it, needs
      // neither the reader nor, without an intent, Stripe: no customer can have paid
      // (M6-T10b). It finishes at once, also with the internet down or while another payment
      // holds the reader. A payment that holds the reader always takes the reader path below.
      const unpresented = async () =>
        cancelRequested && !(await this.everPresented(id)) && !(await this.holdsReader(id));
      if ((await unpresented()) && !a.reference) {
        await this.attempts.releaseUnpresented(locationId, id);
        return { attemptId: id, state: 'CANCELLED', readerReleased: true };
      }
      const adapter = await this.adapterFor(a);
      if (!adapter) return { attemptId: id, state: 'CONFIGURATION_REQUIRED' };
      if (!a.reference) {
        // Another payment holds this reader: wait, and ask Stripe for nothing yet. An
        // attempt without an intent holds nothing, so it can always be cancelled at once.
        if (await this.heldByAnother(a)) return { attemptId: id, state: 'READER_BUSY' };
        const created = await this.run(locationId, a, adapter, 'CREATE');
        if (!created) return { attemptId: id, state: 'UNKNOWN' };
        a = await this.attempts.get(locationId, id);
        if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
        const terminal = await this.terminal(locationId, a, created);
        if (terminal) return terminal;
        // Creating the intent took a while: staff may have cancelled meanwhile.
        if (a.state !== 'RESERVED') return await this.finish(locationId, id, a.state);
        cancelRequested = await this.recovery.cancelRequested(locationId, id);
      }
      const current = a;
      const cancelIntent = async (): Promise<CheckoutStep> => {
        const cancelled = await this.run(locationId, current, adapter, 'CANCEL_INTENT');
        return (
          (cancelled ? await this.terminal(locationId, current, cancelled) : null) ?? {
            attemptId: id,
            state: 'UNKNOWN',
          }
        );
      };
      if (await unpresented()) {
        const seen = (await this.readIntent(locationId, a, adapter)).result;
        return (await this.terminal(locationId, a, seen)) ?? (await cancelIntent());
      }
      // The reader is claimed once there is an intent to present, never before.
      if (!(await this.recovery.acquireReader(locationId, id)))
        return { attemptId: id, state: 'READER_BUSY' };
      const observed = (await this.readIntent(locationId, a, adapter)).result;
      const terminal = await this.terminal(locationId, a, observed);
      if (terminal) return terminal;
      // Asked again now that the reader is ours and Stripe was read: a cancel that arrived
      // meanwhile wins. One that arrives later still is refused its card prompt by the
      // database (no presentation is prepared after a cancel request).
      cancelRequested = await this.recovery.cancelRequested(locationId, id);
      if (cancelRequested) {
        // The reader action first, then the intent, but the payment never waits on the
        // reader (M6-T10b): when its cancel fails now, or can never be confirmed (stopped,
        // its window closed, its answers conflict), the intent is cancelled anyway. Stripe
        // decides that alone and refuses once a card was approved, so nobody is charged for
        // a cancelled payment and the order can take cash. The reader stays held until it
        // is released on proof.
        // One exception. A presentation that was sent and never answered may still reach
        // the reader: clearing the reader now could clear nothing and let that prompt
        // appear afterwards, with no cancel left to clear it. Unless the reader already
        // shows the prompt, the cancel waits for that presentation's lease (a minute at
        // most); the database sends no presentation once the cancel request exists.
        if (await this.presentationInDoubt(id)) {
          let showing = false;
          try {
            const reader = (await this.readReader(locationId, a, adapter)).result;
            showing = reader.kind === 'READER' && reader.action === 'WAITING';
          } catch {
            /* The reader cannot be read: wait. */
          }
          if (!showing) return { attemptId: id, state: 'UNKNOWN' };
        }
        let cleared: PaymentOperationResult | null = null;
        let failed = false;
        try {
          cleared = await this.run(locationId, a, adapter, 'CANCEL_READER');
        } catch (error) {
          if (error instanceof ConfigurationRequired) throw error;
          failed = true;
        }
        // No answer and no failure: another pass is sending it right now. Wait for that one.
        if (!cleared && !failed && !(await this.unresolvable(id, 'CANCEL_READER')))
          return { attemptId: id, state: 'UNKNOWN' };
        return await cancelIntent();
      }
      if (observed.kind === 'INTENT' && observed.state === 'AUTHORIZED') {
        const captured = await this.run(locationId, a, adapter, 'CAPTURE');
        return captured
          ? ((await this.terminal(locationId, a, captured)) ?? { attemptId: id, state: 'UNKNOWN' })
          : { attemptId: id, state: 'UNKNOWN' };
      }
      const generation = await this.generation(id);
      const presented = await this.presented(id, generation);
      const reader = (await this.readReader(locationId, a, adapter)).result;
      if (reader.kind === 'READER' && reader.action === 'WAITING')
        return { attemptId: id, state: 'WAITING' };
      // A decline of the current generation waits for explicit staff retry or cancel; a
      // decline left over from the previous generation means the retry is still due.
      if (presented && reader.kind === 'READER' && reader.failure === 'DECLINED')
        return { attemptId: id, state: 'DECLINED' };
      const processed = await this.run(locationId, a, adapter, 'PROCESS', generation);
      return { attemptId: id, state: processed ? 'WAITING' : 'UNKNOWN' };
    } catch (error) {
      // No new key, release, or made-up failure after a transport/DB interruption.
      return {
        attemptId: id,
        state: error instanceof ConfigurationRequired ? 'CONFIGURATION_REQUIRED' : 'UNKNOWN',
      };
    }
  }
  /** Whether a presentation was ever prepared for this attempt (sent or not). */
  private async everPresented(id: string) {
    return Boolean(
      await this.db
        .selectFrom('payment_operations')
        .select('id')
        .where('attempt_id', '=', id)
        .where('kind', '=', 'PROCESS')
        .executeTakeFirst(),
    );
  }
  /** An operation that can never get one clear answer: its window closed, or its answers conflict. */
  private async unresolvable(id: string, kind: OperationKind) {
    const row = await sql<{ stuck: boolean }>`
      SELECT EXISTS(SELECT 1 FROM payment_operations o WHERE o.attempt_id=${id} AND o.kind=${kind}
        AND (EXISTS(SELECT 1 FROM payment_operation_blocks b WHERE b.operation_id=o.id)
          OR (SELECT count(DISTINCT r.result) FROM payment_operation_responses r WHERE r.operation_id=o.id)>1)) AS stuck`.execute(
      this.db,
    );
    return row.rows[0]?.stuck === true;
  }
  /** A presentation was sent, has no answer saved, and its lease has not run out. */
  private async presentationInDoubt(id: string) {
    const row = await sql<{ doubt: boolean }>`
      SELECT EXISTS(SELECT 1 FROM payment_operations o WHERE o.attempt_id=${id} AND o.kind='PROCESS'
        AND NOT EXISTS(SELECT 1 FROM payment_operation_responses r WHERE r.operation_id=o.id)
        AND EXISTS(SELECT 1 FROM payment_operation_sends s
          WHERE s.operation_id=o.id AND s.lease_until>${this.clock.now()})) AS doubt`.execute(
      this.db,
    );
    return row.rows[0]?.doubt === true;
  }
  /** Another attempt holds the hub's claim on this attempt's reader. */
  private async heldByAnother(a: Attempt) {
    const binding = a.intent.binding;
    return Boolean(
      await this.db
        .selectFrom('checkout_reader_claims')
        .select('attempt_id')
        .where('provider_name', '=', binding.provider)
        .where('provider_environment', '=', binding.environment)
        .where('provider_account_id', '=', binding.accountId)
        .where('reader_id', '=', binding.readerId)
        .where('release_observation_id', 'is', null)
        .where('attempt_id', '<>', a.intent.attemptId)
        .limit(1)
        .executeTakeFirst(),
    );
  }
  private async holdsReader(id: string) {
    const claim = await this.db
      .selectFrom('checkout_reader_claims')
      .select('release_observation_id')
      .where('attempt_id', '=', id)
      .executeTakeFirst();
    return claim?.release_observation_id === null;
  }
  /**
   * M6-T10b, a manager's "check with Stripe now" (the caller checked PAYMENT_REVIEW): read
   * the intent now and save what Stripe says, also when earlier receipts conflict (ordinary
   * recovery stops there before reading), then take the ordinary recovery step, which books
   * a capture or releases a cancellation from that saved reading. Never marks anything by
   * hand: `provider` is what Stripe answered, or null when it did not. With `by`, the check
   * is audited (CARD_PAYMENT_CHECKED: who asked, what Stripe said, what the hub did with it).
   */
  async reconcile(
    locationId: string,
    rawId: string,
    by?: { employeeId: string; deviceId: string; requestId: string | null },
  ): Promise<
    CheckoutStep & { provider: 'PENDING' | 'AUTHORIZED' | 'CAPTURED' | 'CANCELLED' | null }
  > {
    const id = attemptId(rawId);
    const a = await this.attempts.get(locationId, id);
    if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
    let provider: 'PENDING' | 'AUTHORIZED' | 'CAPTURED' | 'CANCELLED' | null = null;
    if (a.reference) {
      const adapter = await this.adapterFor(a);
      if (adapter) {
        try {
          const seen = (await this.readIntent(locationId, a, adapter)).result;
          if (seen.kind === 'INTENT') provider = seen.state;
        } catch {
          /* Stripe did not answer: nothing is decided from silence. */
        }
      }
    }
    const step = await this.advance(locationId, id);
    if (by)
      await this.db
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          actor_employee_id: by.employeeId,
          device_id: by.deviceId,
          action: 'CARD_PAYMENT_CHECKED',
          target_type: 'card_checkout',
          target_id: id,
          reason: null,
          details: JSON.stringify({ provider, before: a.state, result: step.state }),
          request_id: by.requestId,
        })
        .execute();
    return { ...step, provider };
  }
  /**
   * M6-T10b, a manager releases a reader this attempt still holds (the caller checked
   * PAYMENT_REVIEW). Stripe is read first and the ordinary step runs, which usually releases
   * the reader by itself. Only then, on a fresh reader reading, the recovery store applies
   * the manager's release under its rules (payment final, reader idle, no reader cancel
   * that could still land). A reader cancel that never got an answer is stopped for good by
   * the first call that finds the reader idle; the release then succeeds ten minutes after
   * its last send's lease (CANCEL_IN_FLIGHT carries that time).
   */
  async releaseReader(
    locationId: string,
    rawId: string,
    actor: { employeeId: string; deviceId: string },
    requestId: string | null = null,
  ): Promise<ReaderRelease> {
    const id = attemptId(rawId);
    let a = await this.attempts.get(locationId, id);
    if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
    if (!(await this.holdsReader(id))) return { released: true, reason: 'NOT_HELD' };
    const adapter = await this.adapterFor(a);
    if (!adapter || !a.reference) return { released: false, reason: 'CONFIGURATION_REQUIRED' };
    try {
      await this.readIntent(locationId, a, adapter);
    } catch {
      return { released: false, reason: 'PROVIDER_UNREACHABLE' };
    }
    await this.advance(locationId, id);
    if (!(await this.holdsReader(id))) return { released: true, reason: 'RELEASED' };
    a = await this.attempts.get(locationId, id);
    if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
    let proof: string;
    try {
      proof = (await this.readReader(locationId, a, adapter)).row.id;
    } catch {
      // Unreachable, or busy with another payment's card: nothing to release on.
      return { released: false, reason: 'READER_NOT_IDLE' };
    }
    return this.recovery.managerRelease(locationId, id, actor, proof, requestId);
  }
  /**
   * Attempts background recovery should advance: every reserved attempt (its saved,
   * already-authorized intent continues) and every finished attempt that still holds
   * its reader. Paged by id after `after` (oldest first): callers walk the whole set
   * page by page and wrap, so attempts that never record an observation (busy reader,
   * missing configuration) cannot crowd newer checkouts out of a fixed window.
   */
  async pending(locationId: string, limit = 100, after?: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('payment_attempts')
      .select('id')
      .where('location_id', '=', locationId)
      .where((eb) =>
        eb.or([
          eb('state', '=', 'RESERVED'),
          eb.exists(
            eb
              .selectFrom('checkout_reader_claims as c')
              .select('c.attempt_id')
              .whereRef('c.attempt_id', '=', 'payment_attempts.id')
              .where('c.release_observation_id', 'is', null),
          ),
        ]),
      )
      .$if(after !== undefined, (q) => q.where('id', '>', attemptId(after ?? '')))
      .orderBy('id')
      .limit(limit)
      .execute();
    return rows.map((r) => r.id);
  }
  /**
   * Open attempts with an exception a manager must resolve: an operation blocked for
   * reconciliation or answered with conflicting receipts (the same rule as status()).
   * A finished payment is settled and never listed here; neither is trouble with the
   * reader cancel, which keeps only the reader held (pending() follows that).
   */
  async exceptional(locationId: string, limit = 100): Promise<string[]> {
    const rows = await this.db
      .selectFrom('payment_operations as o')
      .innerJoin('payment_attempts as a', 'a.id', 'o.attempt_id')
      .select('o.attempt_id')
      .distinct()
      .where('o.location_id', '=', locationId)
      .where('a.state', '=', 'RESERVED')
      .where('o.kind', '<>', 'CANCEL_READER')
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom('payment_operation_blocks as b')
              .select('b.operation_id')
              .whereRef('b.operation_id', '=', 'o.id'),
          ),
          sql<boolean>`(SELECT count(DISTINCT r.result) FROM payment_operation_responses r WHERE r.operation_id = o.id) > 1`,
        ]),
      )
      .orderBy('o.attempt_id', 'desc')
      .limit(limit)
      .execute();
    return rows.map((r) => r.attempt_id);
  }
  /** When each attempt opened and its order's display number (manager attention list). */
  async summaries(
    locationId: string,
    ids: readonly string[],
  ): Promise<Map<string, { openedAt: Date; changedAt: Date; displayNumber: number | null }>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .selectFrom('payment_attempts as a')
      .innerJoin('orders as o', (j) =>
        j.onRef('o.id', '=', 'a.order_id').onRef('o.location_id', '=', 'a.location_id'),
      )
      .select(['a.id', 'a.created_at', 'a.updated_at', 'o.display_number'])
      .where('a.location_id', '=', locationId)
      .where(
        'a.id',
        'in',
        ids.map((id) => attemptId(id)),
      )
      .execute();
    return new Map(
      rows.map((r) => [
        r.id,
        {
          openedAt: new Date(r.created_at),
          // Last state change (capture or cancel): when a finished attempt finished.
          changedAt: new Date(r.updated_at),
          displayNumber: r.display_number,
        },
      ]),
    );
  }
  /** Card attempts of one order, oldest first (a reloaded screen finds its open checkout). */
  async forOrder(locationId: string, orderId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('payment_attempts')
      .select('id')
      .where('location_id', '=', locationId)
      .where('order_id', '=', orderId)
      .orderBy('id')
      .execute();
    return rows.map((r) => r.id);
  }
  /** What a payment screen shows, from durable facts only; never calls the provider. */
  /**
   * True while any card attempt holds the hub's exclusive claim on this reader (from
   * creation until the reader is released with fresh idle proof). The header light
   * shows such a reader as busy: another order's payment would get READER_BUSY.
   * A database read only; never a provider call.
   */
  async readerHeld(binding: ProviderBinding): Promise<boolean> {
    const row = await this.db
      .selectFrom('checkout_reader_claims')
      .select('attempt_id')
      .where('provider_name', '=', binding.provider)
      .where('provider_environment', '=', binding.environment)
      .where('provider_account_id', '=', binding.accountId)
      .where('reader_id', '=', binding.readerId)
      .where('release_observation_id', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }
  async status(locationId: string, rawId: string): Promise<CheckoutStatus> {
    const id = attemptId(rawId);
    const a = await this.attempts.get(locationId, id);
    if (!a) throw new CheckoutRecoveryError('NOT_FOUND');
    const observations = this.db
      .selectFrom('checkout_observations')
      .where('location_id', '=', locationId)
      .where('attempt_id', '=', id);
    const operations = await this.db
      .selectFrom('payment_operations as o')
      .select((eb) => [
        'o.id',
        'o.kind',
        'o.operation_key',
        eb
          .selectFrom('payment_operation_sends as s')
          .select(({ fn }) => fn.countAll<string>().as('n'))
          .whereRef('s.operation_id', '=', 'o.id')
          .as('sends'),
        eb
          .selectFrom('payment_operation_responses as r')
          .select(({ fn }) => fn.count<string>('r.result').distinct().as('n'))
          .whereRef('r.operation_id', '=', 'o.id')
          .as('distinct_results'),
        eb
          .selectFrom('payment_operation_blocks as b')
          .select('b.operation_id')
          .whereRef('b.operation_id', '=', 'o.id')
          .as('blocked'),
      ])
      .where('o.location_id', '=', locationId)
      .where('o.attempt_id', '=', id)
      .execute();
    const cancelRequested = await this.recovery.cancelRequested(locationId, id);
    const claim = await this.db
      .selectFrom('checkout_reader_claims')
      .select('release_observation_id')
      .where('attempt_id', '=', id)
      .executeTakeFirst();
    const generation = await this.generation(id);
    const captured = Boolean(await this.recovery.firstCapture(locationId, id));
    const latestIntentRow = await observations
      .select('result')
      .where(sql<boolean>`result->>'kind'='INTENT'`)
      .orderBy('ordinal', 'desc')
      .limit(1)
      .executeTakeFirst();
    const latestIntent = latestIntentRow
      ? PaymentOperationResultSchema.parse(latestIntentRow.result)
      : undefined;
    const last = await observations
      .select('recorded_at')
      .orderBy('ordinal', 'desc')
      .limit(1)
      .executeTakeFirst();
    // An exception is about the payment and only while it is open. A finished payment is
    // settled whatever its operations went through, and trouble with the reader cancel
    // never keeps a payment open (M6-T10b): a reader still held shows as readerHeld.
    const payment = operations.filter((o) => o.kind !== 'CANCEL_READER');
    const exception =
      a.state !== 'RESERVED'
        ? null
        : payment.some((o) => Number(o.distinct_results ?? 0) > 1)
          ? 'CONFLICTING_RECEIPTS'
          : payment.some((o) => o.blocked !== null)
            ? 'RECONCILE_REQUIRED'
            : captured
              ? 'CAPTURE_NOT_APPLIED'
              : null;
    const readerHeld = claim?.release_observation_id === null;
    let phase: CheckoutStatus['phase'];
    if (a.state === 'CAPTURED' || captured) phase = 'CAPTURED';
    else if (a.state === 'CANCELLED') phase = 'CANCELLED';
    else if (
      cancelRequested ||
      (latestIntent?.kind === 'INTENT' && latestIntent.state === 'CANCELLED')
    )
      phase = 'CANCELLING';
    // Nothing is presented while another payment holds the reader; this one waits its turn.
    else if (!readerHeld && (await this.heldByAnother(a))) phase = 'READER_BUSY';
    else if (!a.reference) phase = 'CREATING';
    else if (latestIntent?.kind === 'INTENT' && latestIntent.state === 'AUTHORIZED')
      phase = 'AUTHORIZED';
    else {
      // Only the current presentation's receipt, or reads that began after it, describe it.
      const current = operations.find(
        (o) => o.operation_key === this.key(id, 'PROCESS', generation),
      );
      const receipt = current
        ? await observations
            .select(['ordinal', 'observation_key'])
            .where('observation_key', '=', `operation:${current.id}`)
            .executeTakeFirst()
        : undefined;
      const evidence = receipt
        ? await observations
            .select('result')
            .where(sql<boolean>`result->>'kind'='READER'`)
            .where((eb) =>
              eb.or([
                eb('observation_key', '=', receipt.observation_key),
                eb('observed_after', '>=', receipt.ordinal),
              ]),
            )
            .orderBy('ordinal', 'desc')
            .limit(1)
            .executeTakeFirst()
        : undefined;
      const r = evidence ? PaymentOperationResultSchema.parse(evidence.result) : undefined;
      phase =
        r?.kind !== 'READER'
          ? 'PRESENTING'
          : r.action === 'WAITING'
            ? 'WAITING'
            : r.failure === 'DECLINED'
              ? 'DECLINED'
              : r.failure === 'READER_UNAVAILABLE'
                ? 'READER_UNAVAILABLE'
                : 'IDLE';
    }
    const presentations = operations.filter(
      (o) => o.kind === 'PROCESS' && Number(o.sends ?? 0) > 0,
    ).length;
    return CheckoutStatusSchema.parse({
      attemptId: id,
      orderId: a.intent.orderId,
      state: a.state,
      phase,
      presentations,
      generation,
      baseCents: a.intent.baseCents,
      tipCents: a.intent.tipCents,
      cancelRequested,
      readerHeld,
      canRetry:
        phase === 'DECLINED' &&
        exception === null &&
        !cancelRequested &&
        readerHeld &&
        (await this.adapterFor(a)) !== null,
      canCancel: a.state === 'RESERVED' && !cancelRequested && !captured,
      exception,
      lastObservedAt: last?.recorded_at.toISOString() ?? null,
    });
  }
}
