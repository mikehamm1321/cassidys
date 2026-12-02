import {
  PaymentOperationInputSchema,
  PaymentOperationCommandSchema,
  PaymentOperationResultSchema,
  PaymentReservationSchema,
  type PaymentOperationCommand,
  type PaymentOperationResult,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
type Operation = Selectable<Database['payment_operations']>;
type Trx = Transaction<Database>;
export class PaymentOperationError extends Error {
  constructor(
    readonly kind:
      | 'NOT_FOUND'
      | 'KEY_REUSED'
      | 'OPERATION_EXISTS'
      | 'ATTEMPT_UNAVAILABLE'
      | 'RESPONSE_MISMATCH'
      | 'ISOLATION_REQUIRED',
  ) {
    super(kind);
  }
}
function view(row: Operation) {
  return { id: row.id, command: PaymentOperationCommandSchema.parse(row.command) };
}
type Claim =
  | { state: 'WAIT' | 'RECONCILE' }
  | { state: 'DONE'; result: PaymentOperationResult }
  | {
      state: 'SEND';
      sendId: string;
      command: PaymentOperationCommand;
      retryBefore: string;
      leaseUntil: string;
      sentAt: string;
    };
async function isolation(trx: Trx) {
  const result = await sql<{
    mode: string;
  }>`SELECT current_setting('transaction_isolation') AS mode`.execute(trx);
  if (result.rows[0]?.mode !== 'read committed')
    throw new PaymentOperationError('ISOLATION_REQUIRED');
}
/** Internal hub journal. Caller authorizes staff and verifies provider evidence.
 * No transaction spans network I/O; claiming records a POSSIBLE send before dispatch.
 * The pinned adapter must use the saved command unchanged, check its lease immediately
 * before dispatch, and reconcile before deliberate new PROCESS presentations. */
export class PaymentOperationStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}
  async prepare(locationId: string, raw: unknown) {
    const input = PaymentOperationInputSchema.parse(raw);
    return this.db.transaction().execute(async (trx) => {
      await isolation(trx);
      const attempt = await trx
        .selectFrom('payment_attempts')
        .selectAll()
        .where('location_id', '=', locationId)
        .where('id', '=', input.attemptId)
        .forUpdate()
        .executeTakeFirst();
      if (!attempt) throw new PaymentOperationError('NOT_FOUND');
      const prior = await trx
        .selectFrom('payment_operations')
        .selectAll()
        .where('attempt_id', '=', attempt.id)
        .where('operation_key', '=', input.key)
        .executeTakeFirst();
      if (prior) {
        const command = view(prior).command;
        if (command.kind !== input.kind || command.adapterVersion !== input.adapterVersion)
          throw new PaymentOperationError('KEY_REUSED');
        return view(prior);
      }
      if (
        attempt.state !== 'RESERVED' ||
        (input.kind !== 'CREATE' && !attempt.provider_ref) ||
        (input.kind === 'CREATE' && attempt.provider_ref)
      )
        throw new PaymentOperationError('ATTEMPT_UNAVAILABLE');
      const previous = await trx
        .selectFrom('payment_operations')
        .selectAll()
        .where('attempt_id', '=', attempt.id)
        .where('kind', '=', input.kind)
        .execute();
      for (const p of previous) {
        if (
          input.kind !== 'PROCESS' ||
          !(await trx
            .selectFrom('payment_operation_responses')
            .select('send_id')
            .where('operation_id', '=', p.id)
            .executeTakeFirst())
        )
          throw new PaymentOperationError('OPERATION_EXISTS');
      }
      const command = PaymentOperationCommandSchema.parse({
        ...input,
        locationId,
        intent: PaymentReservationSchema.parse(attempt.intent),
        reference: attempt.provider_ref,
      });
      return view(
        await trx
          .insertInto('payment_operations')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            attempt_id: attempt.id,
            kind: input.kind,
            operation_key: input.key,
            command: JSON.stringify(command),
            created_at: this.clock.now(),
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      );
    });
  }
  async get(locationId: string, id: string) {
    const row = await this.db
      .selectFrom('payment_operations')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? view(row) : null;
  }
  private async lock(trx: Trx, locationId: string, id: string) {
    await isolation(trx);
    const row = await trx
      .selectFrom('payment_operations')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new PaymentOperationError('NOT_FOUND');
    return row;
  }
  async claim(locationId: string, id: string): Promise<Claim> {
    return this.db.transaction().execute(async (trx) => {
      const op = await this.lock(trx, locationId, id);
      const responses = await trx
        .selectFrom('payment_operation_responses')
        .select('result')
        .where('operation_id', '=', id)
        .execute();
      if (responses.length) {
        const results = responses.map((r) => PaymentOperationResultSchema.parse(r.result));
        const first = results[0];
        if (!first) throw new PaymentOperationError('RESPONSE_MISMATCH');
        if (results.some((r) => JSON.stringify(r) !== JSON.stringify(results[0])))
          return { state: 'RECONCILE' };
        return { state: 'DONE', result: first };
      }
      const last = await trx
        .selectFrom('payment_operation_sends')
        .selectAll()
        .where('operation_id', '=', id)
        .orderBy('ordinal', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (
        await trx
          .selectFrom('payment_operation_blocks')
          .select('operation_id')
          .where('operation_id', '=', id)
          .executeTakeFirst()
      )
        return { state: 'RECONCILE' };
      const attempt = await trx
        .selectFrom('payment_attempts')
        .select('state')
        .where('id', '=', op.attempt_id)
        .executeTakeFirstOrThrow();
      if (attempt.state !== 'RESERVED') {
        const retry = await sql<{
          allowed: boolean;
        }>`SELECT checkout_terminal_reader_retry(${id}) AS allowed`.execute(trx);
        if (!retry.rows[0]?.allowed) return { state: 'RECONCILE' };
      }
      const now = this.clock.now();
      // One-hour operational margin inside Stripe's 24-hour maximum; never extend on retries.
      const retryBefore = last?.retry_before ?? new Date(now.getTime() + 23 * 60 * 60 * 1000);
      if (now < op.created_at || (last && now < last.sent_at) || now >= retryBefore) {
        await trx
          .insertInto('payment_operation_blocks')
          .values({
            operation_id: id,
            reason: now >= retryBefore ? 'EXPIRED' : 'CLOCK_REGRESSION',
            recorded_at: now,
          })
          .execute();
        return { state: 'RECONCILE' };
      }
      if (last && now < last.lease_until) return { state: 'WAIT' };
      const sendId = this.ids.next(),
        leaseUntil = new Date(Math.min(now.getTime() + 60_000, retryBefore.getTime()));
      await trx
        .insertInto('payment_operation_sends')
        .values({
          id: sendId,
          operation_id: id,
          ordinal: (last?.ordinal ?? 0) + 1,
          sent_at: now,
          lease_until: leaseUntil,
          retry_before: retryBefore,
        })
        .execute();
      return {
        state: 'SEND',
        sendId,
        command: view(op).command,
        retryBefore: retryBefore.toISOString(),
        leaseUntil: leaseUntil.toISOString(),
        sentAt: now.toISOString(),
      };
    });
  }
  /** Accept a matched late reply from ANY recorded send, even after a newer lease or expiry.
   * Conflicting replies remain durable and make claim return RECONCILE, never overwrite facts. */
  async complete(locationId: string, id: string, sendId: string, raw: unknown) {
    const result = PaymentOperationResultSchema.parse(raw);
    await this.db.transaction().execute(async (trx) => {
      const op = await this.lock(trx, locationId, id),
        command = view(op).command;
      const sent = await trx
        .selectFrom('payment_operation_sends')
        .select('id')
        .where('id', '=', sendId)
        .where('operation_id', '=', id)
        .executeTakeFirst();
      if (!sent) throw new PaymentOperationError('NOT_FOUND');
      const reader = ['PROCESS', 'CANCEL_READER'].includes(command.kind);
      if (
        (reader ? result.kind !== 'READER' : result.kind !== 'INTENT') ||
        (command.reference !== null && command.reference !== result.reference) ||
        (result.kind === 'INTENT' &&
          result.receivedCents !==
            (result.state === 'CAPTURED' ? command.intent.baseCents + command.intent.tipCents : 0))
      )
        throw new PaymentOperationError('RESPONSE_MISMATCH');
      const prior = await trx
        .selectFrom('payment_operation_responses')
        .selectAll()
        .where('send_id', '=', sendId)
        .executeTakeFirst();
      if (prior) {
        if (
          JSON.stringify(PaymentOperationResultSchema.parse(prior.result)) !==
          JSON.stringify(result)
        )
          throw new PaymentOperationError('KEY_REUSED');
        return;
      }
      await trx
        .insertInto('payment_operation_responses')
        .values({
          send_id: sendId,
          operation_id: id,
          result: JSON.stringify(result),
          recorded_at: this.clock.now(),
        })
        .execute();
    });
  }
}
