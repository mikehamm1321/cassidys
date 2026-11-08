import { createHash } from 'node:crypto';
import { CachedGeocodeSchema, type CachedGeocode } from '@cassidys/contracts';
import type { GeocodeCache } from '@cassidys/domain';
import type { Db } from '../db';

/** One instance per hub location. Full address strings never enter this derived table. */
export class PgGeocodeCache implements GeocodeCache {
  constructor(
    private readonly db: Db,
    private readonly locationId: string,
  ) {}
  private hash(key: string) {
    return createHash('sha256').update(key).digest('hex');
  }
  async get(key: string): Promise<CachedGeocode | undefined> {
    const row = await this.db
      .selectFrom('geocode_cache')
      .selectAll()
      .where('location_id', '=', this.locationId)
      .where('address_hash', '=', this.hash(key))
      .executeTakeFirst();
    return row
      ? CachedGeocodeSchema.parse({
          provider: row.provider,
          storage: row.storage_policy,
          lookedUpAt: row.looked_up_at.toISOString(),
          freshUntil: row.fresh_until.toISOString(),
          result: row.result,
        })
      : undefined;
  }
  async put(key: string, input: CachedGeocode): Promise<void> {
    const record = CachedGeocodeSchema.parse(input);
    await this.db
      .insertInto('geocode_cache')
      .values({
        location_id: this.locationId,
        address_hash: this.hash(key),
        provider: record.provider,
        storage_policy: record.storage,
        looked_up_at: record.lookedUpAt,
        fresh_until: record.freshUntil,
        result: JSON.stringify(record.result),
      })
      .onConflict((conflict) =>
        conflict
          .columns(['location_id', 'address_hash'])
          .doUpdateSet((eb) => ({
            provider: eb.ref('excluded.provider'),
            storage_policy: eb.ref('excluded.storage_policy'),
            looked_up_at: eb.ref('excluded.looked_up_at'),
            fresh_until: eb.ref('excluded.fresh_until'),
            result: eb.ref('excluded.result'),
          }))
          .whereRef('geocode_cache.looked_up_at', '<', 'excluded.looked_up_at'),
      )
      .execute();
  }
}
