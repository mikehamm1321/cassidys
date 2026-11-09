import { createHash } from 'node:crypto';
import {
  CardInboxFailureSchema,
  CardInboxRecordSchema,
  VerifiedCardObservationSchema,
  type CardInboxRecord,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { ConfirmedCardStore } from './confirmed-card';
import { CashError } from './cash-errors';

export class CardInboxError extends Error {
  constructor(readonly kind: 'KEY_REUSED' | 'NOT_FOUND') {
    super(kind);
  }
}

/** Internal trusted adapter port. No network, signature verification or public API.
 * Save a verified observation first; applying it is a separate transaction so
 * rejection/rollback never erases a confirmed provider fact. */
export class VerifiedCardInboxStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async observe(locationId: string, raw: unknown): Promise<CardInboxRecord> {
    const input = VerifiedCardObservationSchema.parse(raw);
    const scope = input.capture.providerScope;
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('verified_card_inbox')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          provider_name: scope.provider,
          provider_environment: scope.environment,
          provider_account_id: input.capture.providerAccountId,
          source: input.source,
          event_ref: input.eventRef,
          observation_hash: hash,
          observation: JSON.stringify(input),
          state: 'PENDING',
          result: 'null',
          failure_code: null,
          recorded_at: this.clock.now(),
          finished_at: null,
        })
        .onConflict((oc) =>
          oc
            .columns([
              'provider_name',
              'provider_environment',
              'provider_account_id',
              'source',
              'event_ref',
            ])
            .doNothing(),
        )
        .execute();
      const saved = await trx
        .selectFrom('verified_card_inbox')
        .selectAll()
        .where('provider_name', '=', scope.provider)
        .where('provider_environment', '=', scope.environment)
        .where('provider_account_id', '=', input.capture.providerAccountId)
        .where('source', '=', input.source)
        .where('event_ref', '=', input.eventRef)
        .executeTakeFirstOrThrow();
      if (saved.location_id !== locationId || saved.observation_hash !== hash)
        throw new CardInboxError('KEY_REUSED');
      return view(saved);
    });
  }

  async get(locationId: string, id: string): Promise<CardInboxRecord | null> {
    const row = await this.db
      .selectFrom('verified_card_inbox')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? view(row) : null;
  }

  async pending(locationId: string, limit = 50): Promise<string[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new RangeError('Invalid inbox batch limit');
    const rows = await this.db
      .selectFrom('verified_card_inbox')
      .select('id')
      .where('location_id', '=', locationId)
      .where('state', '=', 'PENDING')
      .orderBy('recorded_at')
      .orderBy('id')
      .limit(limit)
      .execute();
    return rows.map((row) => row.id);
  }

  async apply(locationId: string, id: string): Promise<CardInboxRecord> {
    try {
      return await this.db.transaction().execute(async (trx) => {
        // One inbox entry per transaction; then order -> location locks in accounting.
        const row = await trx
          .selectFrom('verified_card_inbox')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst();
        if (!row) throw new CardInboxError('NOT_FOUND');
        if (row.state !== 'PENDING') return view(row);
        const input = VerifiedCardObservationSchema.parse(row.observation);
        const result = await new ConfirmedCardStore(
          this.db,
          this.clock,
          this.ids,
        ).recordInTransaction(trx, locationId, input.capture, { actor: input.actor });
        await trx
          .updateTable('verified_card_inbox')
          .set({ state: 'APPLIED', result: JSON.stringify(result), finished_at: this.clock.now() })
          .where('id', '=', id)
          .execute();
        return { id, state: 'APPLIED', result, failureCode: null };
      });
    } catch (error) {
      // Only known business rejections become exceptions. DB/constraint/process
      // failures remain pending and retryable; never store raw error messages.
      if (!(error instanceof CashError)) throw error;
      const failure = CardInboxFailureSchema.safeParse(error.kind);
      if (!failure.success) throw error;
      await this.db
        .updateTable('verified_card_inbox')
        .set({ state: 'EXCEPTION', failure_code: failure.data, finished_at: this.clock.now() })
        .where('location_id', '=', locationId)
        .where('id', '=', id)
        .where('state', '=', 'PENDING')
        .execute();
      // Another worker may have committed between rollback and this conditional mark.
      const saved = await this.get(locationId, id);
      if (!saved) throw new CardInboxError('NOT_FOUND');
      return saved;
    }
  }
}

function view(row: {
  id: string;
  state: string;
  result: unknown;
  failure_code: string | null;
}): CardInboxRecord {
  return CardInboxRecordSchema.parse({
    id: row.id,
    state: row.state,
    result: row.result,
    failureCode: row.failure_code,
  });
}
