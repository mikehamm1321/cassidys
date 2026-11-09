import type { IntegrationScope } from '@cassidys/contracts';
import type { Db } from '../db';
import { newToken, tokenHash } from '../staff/crypto';

/** What the hub knows about a key: never the key itself. */
export interface IntegrationKeyRow {
  id: string;
  locationId: string;
  name: string;
  scope: IntegrationScope;
  keyPrefix: string;
  createdAt: Date;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
}

/** Keys look like `cpk_<43 base64url chars>`; the prefix makes them easy to spot and scan for. */
export const INTEGRATION_KEY_PREFIX = 'cpk_';
const KEY_SHAPE = /^cpk_[A-Za-z0-9_-]{43}$/;

const toRow = (r: {
  id: string;
  location_id: string;
  name: string;
  scope: IntegrationScope;
  key_prefix: string;
  created_at: Date | string;
  revoked_at: Date | string | null;
  last_used_at: Date | string | null;
}): IntegrationKeyRow => ({
  id: r.id,
  locationId: r.location_id,
  name: r.name,
  scope: r.scope,
  keyPrefix: r.key_prefix,
  createdAt: new Date(r.created_at),
  revokedAt: r.revoked_at === null ? null : new Date(r.revoked_at),
  lastUsedAt: r.last_used_at === null ? null : new Date(r.last_used_at),
});

/**
 * Integration API keys (M7-T03a). Only a SHA-256 hash and a short display prefix are
 * stored; `create` returns the key once. Revoking keeps the row.
 */
export class IntegrationKeyStore {
  constructor(private readonly db: Db) {}

  async create(input: {
    id: string;
    locationId: string;
    name: string;
    scope: IntegrationScope;
    now: Date;
  }): Promise<{ key: string; row: IntegrationKeyRow }> {
    const key = `${INTEGRATION_KEY_PREFIX}${newToken()}`;
    const inserted = await this.db
      .insertInto('integration_keys')
      .values({
        id: input.id,
        location_id: input.locationId,
        name: input.name.trim(),
        scope: input.scope,
        key_prefix: key.slice(0, 10),
        key_hash: tokenHash(key),
        created_at: input.now,
        revoked_at: null,
        last_used_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { key, row: toRow(inserted) };
  }

  /** The key's row when the text has the key shape and matches a stored hash; revoked rows included. */
  async byKey(key: string): Promise<IntegrationKeyRow | undefined> {
    if (!KEY_SHAPE.test(key)) return undefined;
    const row = await this.db
      .selectFrom('integration_keys')
      .selectAll()
      .where('key_hash', '=', tokenHash(key))
      .executeTakeFirst();
    return row === undefined ? undefined : toRow(row);
  }

  async list(locationId: string): Promise<IntegrationKeyRow[]> {
    const rows = await this.db
      .selectFrom('integration_keys')
      .selectAll()
      .where('location_id', '=', locationId)
      .orderBy('created_at')
      .execute();
    return rows.map(toRow);
  }

  /** Revoke once; true when this call revoked it. */
  async revoke(locationId: string, id: string, now: Date): Promise<boolean> {
    const result = await this.db
      .updateTable('integration_keys')
      .set({ revoked_at: now })
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) === 1;
  }

  /** Record use, at most once per interval (callers pass the threshold). */
  async touch(id: string, now: Date, olderThan: Date): Promise<void> {
    await this.db
      .updateTable('integration_keys')
      .set({ last_used_at: now })
      .where('id', '=', id)
      .where((eb) => eb.or([eb('last_used_at', 'is', null), eb('last_used_at', '<', olderThan)]))
      .execute();
  }
}
