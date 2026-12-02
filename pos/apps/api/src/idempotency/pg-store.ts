import type { Db } from '@cassidys/database';
import type { ClaimResult, IdempotencyRecord, IdempotencyStore } from './store';

/** Postgres-backed store over the `idempotency_keys` table (migration 2026110601). */
export class PgIdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: Db) {}

  async claim(input: {
    scope: string;
    key: string;
    requestHash: string;
    expiresAt: Date;
    now?: Date;
  }): Promise<ClaimResult> {
    // The primary key (scope, key) makes this race-safe: concurrent inserts for the
    // same key all hit ON CONFLICT and exactly one returns a row. Taking over an expired
    // row is the same single statement: the conflicting row is locked, so a second
    // concurrent takeover waits, then sees the fresh expiry and updates nothing.
    const now = input.now;
    const inserted = await this.db
      .insertInto('idempotency_keys')
      .values({
        scope: input.scope,
        key: input.key,
        request_hash: input.requestHash,
        response_status: null,
        response_body: null,
        expires_at: input.expiresAt,
      })
      .onConflict((oc) =>
        now === undefined
          ? oc.columns(['scope', 'key']).doNothing()
          : oc
              .columns(['scope', 'key'])
              .doUpdateSet((eb) => ({
                request_hash: eb.ref('excluded.request_hash'),
                response_status: null,
                response_body: null,
                expires_at: eb.ref('excluded.expires_at'),
              }))
              .where('idempotency_keys.expires_at', '<=', now),
      )
      .returning('key')
      .executeTakeFirst();
    if (inserted !== undefined) return { kind: 'claimed' };

    const row = await this.db
      .selectFrom('idempotency_keys')
      .select(['scope', 'key', 'request_hash', 'response_status', 'response_body', 'expires_at'])
      .where('scope', '=', input.scope)
      .where('key', '=', input.key)
      .executeTakeFirst();
    if (row === undefined) {
      // Deleted between our insert and select (expiry purge): try once more.
      return this.claim(input);
    }
    const record: IdempotencyRecord = {
      scope: row.scope,
      key: row.key,
      requestHash: row.request_hash,
      responseStatus: row.response_status,
      responseBody: row.response_body,
      expiresAt: row.expires_at,
    };
    return { kind: 'existing', record };
  }

  async complete(
    scope: string,
    key: string,
    status: number,
    body: unknown,
    expiresAt: Date,
    claimExpiresAt?: Date,
  ): Promise<void> {
    let query = this.db
      .updateTable('idempotency_keys')
      .set({
        response_status: status,
        response_body: JSON.stringify(body ?? null),
        expires_at: expiresAt,
      })
      .where('scope', '=', scope)
      .where('key', '=', key);
    if (claimExpiresAt !== undefined)
      query = query.where('response_status', 'is', null).where('expires_at', '=', claimExpiresAt);
    await query.execute();
  }

  async release(scope: string, key: string, claimExpiresAt?: Date): Promise<void> {
    let query = this.db
      .deleteFrom('idempotency_keys')
      .where('scope', '=', scope)
      .where('key', '=', key);
    if (claimExpiresAt !== undefined)
      query = query.where('response_status', 'is', null).where('expires_at', '=', claimExpiresAt);
    await query.execute();
  }

  async purgeExpired(now: Date): Promise<number> {
    const result = await this.db
      .deleteFrom('idempotency_keys')
      .where('expires_at', '<=', now)
      .executeTakeFirst();
    return Number(result.numDeletedRows);
  }
}
