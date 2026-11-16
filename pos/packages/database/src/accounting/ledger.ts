import { createHash } from 'node:crypto';
import { LedgerPostSchema, type LedgerPost, type MoneyAccount } from '@cassidys/contracts';
import { add, businessDate, cents, type Clock, type IdGen } from '@cassidys/domain';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OutboxQueue } from '../outbox/queue';

export class LedgerError extends Error {
  constructor(
    readonly kind:
      | 'KEY_REUSED'
      | 'SOURCE_USED'
      | 'NOT_FOUND'
      | 'ACCOUNT_NOT_FOUND'
      | 'BALANCE_OVERFLOW'
      | 'ISOLATION_REQUIRED',
  ) {
    super(
      {
        KEY_REUSED: 'Money command key already used with different content',
        SOURCE_USED: 'Money source has already been posted',
        NOT_FOUND: 'Location not found',
        ACCOUNT_NOT_FOUND: 'Money account reference not found at this location',
        BALANCE_OVERFLOW: 'Money account balance exceeds safe cents',
        ISOLATION_REQUIRED: 'Money writes require read committed isolation',
      }[kind],
    );
  }
}
interface Context {
  actor: { employeeId: string; deviceId: string };
  key: string;
}
export class LedgerStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  /** Internal service entry point, not an authorization boundary or public command API. */
  post(locationId: string, raw: LedgerPost, context: Context) {
    return this.db
      .transaction()
      .execute((trx) => this.postInTransaction(trx, locationId, raw, context));
  }
  /** Caller checks authority and locks affected orders before this location lock. */
  async postInTransaction(
    trx: Transaction<Database>,
    locationId: string,
    raw: LedgerPost,
    context: Context,
  ) {
    const input = LedgerPostSchema.parse(raw);
    const isolation = await sql<{
      isolation: string;
    }>`select current_setting('transaction_isolation') as isolation`.execute(trx);
    if (isolation.rows[0]?.isolation !== 'read committed')
      throw new LedgerError('ISOLATION_REQUIRED');
    const hash = createHash('sha256')
      .update(
        JSON.stringify({
          input,
          actor: { employeeId: context.actor.employeeId, deviceId: context.actor.deviceId },
        }),
      )
      .digest('hex');
    const location = await trx
      .selectFrom('locations')
      .select(['id', 'timezone', 'business_day_cutoff'])
      .where('id', '=', locationId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!location) throw new LedgerError('NOT_FOUND');
    const prior = await trx
      .selectFrom('journal_transactions')
      .select(['id', 'command_hash'])
      .where('location_id', '=', locationId)
      .where('command_key', '=', context.key)
      .executeTakeFirst();
    if (prior) {
      if (prior.command_hash !== hash) throw new LedgerError('KEY_REUSED');
      return { transactionId: prior.id };
    }
    const source = await trx
      .selectFrom('journal_transactions')
      .select('id')
      .where('location_id', '=', locationId)
      .where('source_type', '=', input.sourceType)
      .where('source_id', '=', input.sourceId)
      .executeTakeFirst();
    if (source) throw new LedgerError('SOURCE_USED');
    const postings: { account_id: string; delta_cents: number }[] = [];
    for (const posting of input.postings) {
      const id = await this.account(trx, locationId, posting.account);
      const row = await trx
        .selectFrom('journal_postings')
        .select(sql<string>`COALESCE(sum(delta_cents),0)::text`.as('balance'))
        .where('account_id', '=', id)
        .executeTakeFirstOrThrow();
      try {
        add(cents(Number(row.balance)), cents(posting.deltaCents));
      } catch {
        throw new LedgerError('BALANCE_OVERFLOW');
      }
      postings.push({ account_id: id, delta_cents: posting.deltaCents });
    }
    const now = this.clock.now(),
      id = this.ids.next();
    await trx
      .insertInto('journal_transactions')
      .values({
        id,
        location_id: locationId,
        command_key: context.key,
        command_hash: hash,
        source_type: input.sourceType,
        source_id: input.sourceId,
        reason: input.reason,
        business_date: businessDate(now, location.timezone, location.business_day_cutoff),
        recorded_at: now,
        actor_id: context.actor.employeeId,
        device_id: context.actor.deviceId,
      })
      .execute();
    await trx
      .insertInto('journal_postings')
      .values(
        postings.map((posting, i) => ({
          location_id: locationId,
          transaction_id: id,
          position: i + 1,
          ...posting,
        })),
      )
      .execute();
    await OutboxQueue.enqueue(trx, {
      id: this.ids.next(),
      locationId,
      topic: `money.${locationId}`,
      eventType: 'ledger.posted',
      payload: { transactionId: id },
      availableAt: now,
    });
    return { transactionId: id };
  }
  private async account(
    trx: Transaction<Database>,
    locationId: string,
    ref: MoneyAccount,
  ): Promise<string> {
    const drawerId = 'drawerId' in ref ? ref.drawerId : null;
    const shiftId = 'shiftId' in ref ? ref.shiftId : null;
    let query = trx
      .selectFrom('money_accounts')
      .select('id')
      .where('location_id', '=', locationId)
      .where('kind', '=', ref.kind);
    query = drawerId
      ? query.where('drawer_id', '=', drawerId)
      : query.where('drawer_id', 'is', null);
    query = shiftId ? query.where('shift_id', '=', shiftId) : query.where('shift_id', 'is', null);
    const prior = await query.executeTakeFirst();
    if (prior) return prior.id;
    if (
      drawerId &&
      !(await trx
        .selectFrom('cash_drawers')
        .select('id')
        .where('id', '=', drawerId)
        .where('location_id', '=', locationId)
        .executeTakeFirst())
    )
      throw new LedgerError('ACCOUNT_NOT_FOUND');
    if (
      shiftId &&
      !(await trx
        .selectFrom('driver_shifts')
        .select('id')
        .where('id', '=', shiftId)
        .where('location_id', '=', locationId)
        .executeTakeFirst())
    )
      throw new LedgerError('ACCOUNT_NOT_FOUND');
    const id = this.ids.next();
    await trx
      .insertInto('money_accounts')
      .values({
        id,
        location_id: locationId,
        kind: ref.kind,
        drawer_id: drawerId,
        shift_id: shiftId,
      })
      .execute();
    return id;
  }
  async balances(locationId: string) {
    const rows = await this.db
      .selectFrom('money_accounts as a')
      .leftJoin('journal_postings as p', 'p.account_id', 'a.id')
      .select([
        'a.id',
        'a.kind',
        'a.drawer_id',
        'a.shift_id',
        sql<string>`COALESCE(sum(p.delta_cents),0)::text`.as('balance'),
      ])
      .where('a.location_id', '=', locationId)
      .groupBy(['a.id', 'a.kind', 'a.drawer_id', 'a.shift_id'])
      .orderBy('a.id')
      .execute();
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      drawerId: row.drawer_id,
      shiftId: row.shift_id,
      balanceCents: cents(Number(row.balance)),
    }));
  }
}
