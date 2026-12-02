import { createHash } from 'node:crypto';
import {
  CustomerInputSchema,
  CustomerSchema,
  CustomerSavedSchema,
  type Customer,
  type CustomerInput,
  type CustomerSaved,
  type CustomerSearch,
  type OrderActor,
} from '@cassidys/contracts';
import { normalizeCustomerPhone, type Clock, type IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { OutboxQueue } from '../outbox/queue';

export class CustomerStoreError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'CONFLICT' | 'KEY_REUSED' | 'ERASED',
    message: string,
  ) {
    super(message);
  }
}
export class CustomerStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async get(locationId: string, id: string): Promise<Customer | undefined> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute((trx) => this.read(trx, locationId, id));
  }
  /** The customer inside the caller's transaction (also used by the privacy export). */
  async read(db: Db, locationId: string, id: string): Promise<Customer | undefined> {
    const row = await db
      .selectFrom('customers')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) return undefined;
    const phones = await db
      .selectFrom('customer_contacts')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('customer_id', '=', id)
      .orderBy('is_primary', 'desc')
      .orderBy('id')
      .execute();
    const addresses = await db
      .selectFrom('customer_addresses')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('customer_id', '=', id)
      .orderBy('is_primary', 'desc')
      .orderBy('id')
      .execute();
    const preferences = await db
      .selectFrom('customer_preferences')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('customer_id', '=', id)
      .executeTakeFirst();
    return CustomerSchema.parse({
      id,
      locationId,
      version: row.version,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      details: {
        name: row.name,
        notes: row.notes,
        flags: [
          ...(preferences?.vip ? ['VIP'] : []),
          ...(preferences?.no_delivery ? ['NO_DELIVERY'] : []),
        ],
        phones: phones.map((p) => ({
          id: p.id,
          label: p.label,
          number: p.value,
          primary: p.is_primary,
        })),
        addresses: addresses.map((a) => ({
          id: a.id,
          label: a.label,
          line1: a.line1,
          line2: a.line2,
          city: a.city,
          region: a.region,
          postalCode: a.postal_code,
          country: a.country,
          instructions: a.instructions,
          primary: a.is_primary,
        })),
      },
    });
  }
  /**
   * Customers at this location with exactly this phone (E.164), for matching an AI phone
   * caller (M7-T06); at most `limit`. The contact id is the phone to attach.
   */
  async phoneMatches(
    locationId: string,
    phone: string,
    limit = 3,
  ): Promise<{ customerId: string; name: string; version: number; contactId: string }[]> {
    if (!/^\+[1-9]\d{1,14}$/.test(phone)) throw new Error('Invalid customer phone');
    return this.db
      .selectFrom('customers as c')
      .innerJoin('customer_contacts as p', 'p.customer_id', 'c.id')
      .select(['c.id as customerId', 'c.name as name', 'c.version as version', 'p.id as contactId'])
      .where('c.location_id', '=', locationId)
      .where('p.location_id', '=', locationId)
      .where('p.kind', '=', 'PHONE')
      .where('p.value', '=', phone)
      .orderBy('c.name')
      .orderBy('c.id')
      .limit(limit)
      .execute();
  }

  async search(locationId: string, prefix: string): Promise<CustomerSearch> {
    // Defence in depth: caller supplies a normalized prefix, never SQL wildcard syntax.
    if (!/^\+[1-9]\d{2,14}$/.test(prefix)) throw new Error('Invalid customer lookup prefix');
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const rows = await trx
          .selectFrom('customers as c')
          .innerJoin('customer_contacts as p', 'p.customer_id', 'c.id')
          .select(['c.id', 'c.name', 'c.version'])
          .distinct()
          .where('c.location_id', '=', locationId)
          .where('p.location_id', '=', locationId)
          .where('p.value', 'like', `${prefix}%`)
          .orderBy('c.name')
          .orderBy('c.id')
          .limit(21)
          .execute();
        const selected = rows.slice(0, 20),
          ids = selected.map((c) => c.id);
        if (!ids.length) return { customers: [], truncated: false };
        const phones = await trx
          .selectFrom('customer_contacts')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('customer_id', 'in', ids)
          .orderBy('is_primary', 'desc')
          .orderBy('id')
          .execute();
        const prefs = await trx
          .selectFrom('customer_preferences')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('customer_id', 'in', ids)
          .execute();
        return {
          truncated: rows.length > 20,
          customers: selected.map((c) => {
            const p = prefs.find((row) => row.customer_id === c.id);
            return {
              ...c,
              phones: phones
                .filter((row) => row.customer_id === c.id)
                .map((row) => ({
                  id: row.id,
                  label: row.label,
                  number: row.value,
                  primary: row.is_primary,
                })),
              flags: [
                ...(p?.vip ? ['VIP' as const] : []),
                ...(p?.no_delivery ? ['NO_DELIVERY' as const] : []),
              ],
            };
          }),
        };
      });
  }
  async save(input: {
    locationId: string;
    id: string;
    expectedVersion: number;
    details: CustomerInput;
    key: string;
    actor: OrderActor;
  }): Promise<CustomerSaved> {
    const details = CustomerInputSchema.parse(input.details);
    for (const phone of details.phones) {
      if (normalizeCustomerPhone(phone.number) !== phone.number)
        throw new Error('Phone must be canonical');
    }
    const hash = createHash('sha256')
      .update(
        JSON.stringify({
          id: input.id,
          expectedVersion: input.expectedVersion,
          details,
          actor: input.actor,
        }),
      )
      .digest('hex');
    return this.db.transaction().execute(async (trx) => {
      // Serialize location command keys, including creates where no customer row exists yet.
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', input.locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const prior = await trx
        .selectFrom('audit_logs')
        .select('details')
        .where('location_id', '=', input.locationId)
        .where('action', '=', 'CUSTOMER_SAVE')
        .where('request_id', '=', input.key)
        .executeTakeFirst();
      if (prior) {
        if (prior.details['hash'] !== hash)
          throw new CustomerStoreError(
            'KEY_REUSED',
            'Customer save key already used with different content',
          );
        return CustomerSavedSchema.parse(prior.details['result']);
      }
      // An erased customer stays erased: a late save from a terminal cannot bring them back.
      const erased = await trx
        .selectFrom('privacy_erasures')
        .select('id')
        .where('location_id', '=', input.locationId)
        .where('customer_id', '=', input.id)
        .executeTakeFirst();
      if (erased) throw new CustomerStoreError('ERASED', 'This customer was erased');
      const current = await trx
        .selectFrom('customers')
        .select('version')
        .where('id', '=', input.id)
        .where('location_id', '=', input.locationId)
        .forUpdate()
        .executeTakeFirst();
      if (!current && input.expectedVersion !== 0)
        throw new CustomerStoreError('NOT_FOUND', 'Customer not found');
      if (current && current.version !== input.expectedVersion)
        throw new CustomerStoreError('CONFLICT', 'Customer changed; reload before saving');
      const now = this.clock.now(),
        version = (current?.version ?? 0) + 1;
      if (!current)
        await trx
          .insertInto('customers')
          .values({
            id: input.id,
            location_id: input.locationId,
            name: details.name,
            notes: details.notes,
            version,
            created_at: now,
            updated_at: now,
          })
          .execute();
      else
        await trx
          .updateTable('customers')
          .set({ name: details.name, notes: details.notes, version, updated_at: now })
          .where('id', '=', input.id)
          .where('location_id', '=', input.locationId)
          .execute();
      // The locked aggregate owns these children. ID collisions elsewhere roll back the save.
      await trx
        .deleteFrom('customer_contacts')
        .where('customer_id', '=', input.id)
        .where('location_id', '=', input.locationId)
        .execute();
      await trx
        .deleteFrom('customer_addresses')
        .where('customer_id', '=', input.id)
        .where('location_id', '=', input.locationId)
        .execute();
      if (details.phones.length)
        await trx
          .insertInto('customer_contacts')
          .values(
            details.phones.map((p) => ({
              id: p.id,
              location_id: input.locationId,
              customer_id: input.id,
              kind: 'PHONE' as const,
              value: p.number,
              label: p.label,
              is_primary: p.primary,
            })),
          )
          .execute();
      if (details.addresses.length)
        await trx
          .insertInto('customer_addresses')
          .values(
            details.addresses.map((a) => ({
              id: a.id,
              location_id: input.locationId,
              customer_id: input.id,
              label: a.label,
              line1: a.line1,
              line2: a.line2,
              city: a.city,
              region: a.region,
              postal_code: a.postalCode,
              country: a.country,
              instructions: a.instructions,
              is_primary: a.primary,
            })),
          )
          .execute();
      const flags = {
        vip: details.flags.includes('VIP'),
        no_delivery: details.flags.includes('NO_DELIVERY'),
      };
      await trx
        .insertInto('customer_preferences')
        .values({ customer_id: input.id, location_id: input.locationId, ...flags })
        .onConflict((oc) => oc.column('customer_id').doUpdateSet(flags))
        .execute();
      const result = { customerId: input.id, version };
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: input.locationId,
          occurred_at: now,
          actor_employee_id: input.actor.employeeId,
          device_id: input.actor.deviceId,
          action: 'CUSTOMER_SAVE',
          target_type: 'customer',
          target_id: input.id,
          reason: null,
          request_id: input.key,
          details: JSON.stringify({ hash, result }),
        })
        .execute();
      await OutboxQueue.enqueue(trx, {
        id: this.ids.next(),
        locationId: input.locationId,
        topic: `system.${input.locationId}`,
        eventType: 'customer.changed',
        payload: result,
        availableAt: now,
      });
      return result;
    });
  }
}
