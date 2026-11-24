import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  addressCacheKey,
  addressCacheKeysForErasure,
  systemIdGen,
  type Clock,
  type IdGen,
} from '@cassidys/domain';
import { CUSTOMER_MESSAGE_RETENTION_DAYS, type CustomerExport } from '@cassidys/contracts';
import type { Db } from '../db';
import { OutboxQueue } from '../outbox/queue';
import { eraseDriverSlips } from '../production/driver-slip';
import { CustomerStore } from './store';
import { eraseLoyaltyFor, loyaltyExportFor } from './loyalty';
import { customerCreditsExportFor, eraseCustomerCreditsFor } from './credits';
import {
  customerMessagesExportFor,
  eraseCustomerMessagesFor,
  sweepCustomerMessages,
} from '../messages/privacy';
import { SupportIncidentStore } from '../support/store';

/**
 * M10-T08 customer privacy (ADR-0013, docs/security/PRIVACY.md): export everything the hub
 * holds about a customer, and erase them. Erasure redacts their orders' history in place
 * (the append-only trigger accepts only `privacy_redact_order_json`), deletes the profile,
 * and records the erasure without personal data.
 */
export type ErasureReason = 'CUSTOMER_REQUEST' | 'OWNER_DECISION';

export class PrivacyError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'ORDERS_OPEN' | 'CONFLICT',
    message: string,
    /** What names each open order: its number, or (R-90) the time it is for when it has none. */
    readonly openOrders: readonly {
      id: string;
      displayNumber: number | null;
      scheduledAt: string | null;
    }[] = [],
  ) {
    super(message);
  }
}

export interface ErasureResult {
  customerId: string;
  ordersRedacted: number;
  erasedAt: string;
  /** True when this customer had already been erased (a repeated request). */
  alreadyErased: boolean;
}

/** Final for erasure: done or cancelled, settled, not disputed (ADR-0013 decision 3). */
const DONE = ['PICKED_UP', 'SERVED', 'DELIVERED', 'COMPLETED'] as const;

/**
 * In progress, unpaid or disputed: erasure refuses such an order, and the retention sweep
 * leaves it (and its caller's details) for a later run.
 */
function isOpen(o: { fulfillment_status: string; payment_status: string }): boolean {
  const done = (DONE as readonly string[]).includes(o.fulfillment_status);
  const cancelled = o.fulfillment_status === 'CANCELLED';
  if (!done && !cancelled) return true;
  if (o.payment_status === 'DISPUTED') return true;
  return !cancelled && ['UNPAID', 'PARTIALLY_PAID'].includes(o.payment_status);
}

/** The stored copy of a cleared ticket: the TicketDocument shape, one line. */
const clearedTicket = (text: string) =>
  JSON.stringify({
    version: 1,
    columns: 32,
    lines: [{ text, bold: false, invert: false, scale: 1, align: 'left' }],
    feedLines: 0,
    cut: 'none',
  });
const CLEARED_TICKET = clearedTicket('Ticket cleared: customer data erased');
const SWEPT_TICKET = clearedTicket('Ticket cleared: customer notes removed');

/**
 * The current-lines copy of item notes (order_lines and the kitchen items of tickets). These
 * tables are not append-only; the history copies go through the redaction functions.
 */
async function clearLineNotes(trx: Db, orderIds: readonly string[]): Promise<void> {
  if (orderIds.length === 0) return;
  await sql`
    UPDATE order_lines SET note = NULL, kitchen = kitchen - 'note'
    WHERE order_id = ANY(${orderIds}::uuid[]) AND (note IS NOT NULL OR kitchen ? 'note')`.execute(
    trx,
  );
  await sql`
    UPDATE production_items i SET kitchen = i.kitchen - 'note'
    FROM production_tickets t
    WHERE t.id = i.ticket_id AND t.order_id = ANY(${orderIds}::uuid[]) AND i.kitchen ? 'note'`.execute(
    trx,
  );
}

/** The orders a customer appears in. `exclusive`: no other customer was ever on it. */
interface Scope {
  all: string[];
  exclusive: string[];
  shared: string[];
}

export class PrivacyStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  /**
   * Every order this customer appears in: linked now, in any revision, event or delivery
   * resolution, plus AI phone orders from their number that never had a customer. An order
   * that also carried someone else (the cashier changed the customer) is `shared`: only the
   * parts that carry this customer are theirs.
   */
  private async scope(
    db: Db,
    locationId: string,
    customerId: string,
    phones: readonly string[],
  ): Promise<Scope> {
    const rows = await sql<{ id: string; exclusive: boolean }>`
      WITH carried AS (
        SELECT id AS order_id FROM orders
          WHERE location_id = ${locationId} AND customer_id = ${customerId}
        UNION
        SELECT r.order_id FROM order_revisions r JOIN orders o ON o.id = r.order_id
          WHERE o.location_id = ${locationId}
            AND r.snapshot -> 'customer' ->> 'customerId' = ${customerId}
        UNION
        SELECT e.order_id FROM order_events e
          WHERE e.location_id = ${locationId}
            AND (e.payload -> 'customer' ->> 'customerId' = ${customerId}
              OR e.payload -> 'delivery' ->> 'customerId' = ${customerId})
        UNION
        SELECT a.order_id FROM ai_order_requests a
          WHERE a.location_id = ${locationId} AND a.caller_phone = ANY(${phones}::text[])
            AND NOT EXISTS (
              SELECT 1 FROM order_revisions r
              WHERE r.order_id = a.order_id AND jsonb_typeof(r.snapshot -> 'customer') = 'object')
      )
      SELECT c.order_id AS id, NOT EXISTS (
        SELECT 1 FROM order_revisions r
        WHERE r.order_id = c.order_id
          AND jsonb_typeof(r.snapshot -> 'customer') = 'object'
          AND r.snapshot -> 'customer' ->> 'customerId' <> ${customerId}
      ) AS exclusive
      FROM carried c`.execute(db);
    return {
      all: rows.rows.map((r) => r.id),
      exclusive: rows.rows.filter((r) => r.exclusive).map((r) => r.id),
      shared: rows.rows.filter((r) => !r.exclusive).map((r) => r.id),
    };
  }

  /**
   * Orders that keep a customer from being erased: in progress, unpaid or disputed. Locks
   * them, so a dispute or a payment cannot land while the erasure runs.
   */
  private async lockOpen(db: Db, locationId: string, orderIds: readonly string[]) {
    if (orderIds.length === 0) return [];
    const rows = await db
      .selectFrom('orders')
      .select(['id', 'display_number', 'fulfillment_status', 'payment_status', 'scheduled_at'])
      .where('location_id', '=', locationId)
      .where('id', 'in', orderIds)
      .orderBy('created_at')
      .forUpdate()
      .execute();
    return rows.filter(isOpen).map((o) => ({
      id: o.id,
      displayNumber: o.display_number,
      scheduledAt: o.scheduled_at === null ? null : new Date(o.scheduled_at).toISOString(),
    }));
  }

  private async phonesOf(db: Db, locationId: string, customerId: string): Promise<string[]> {
    const rows = await db
      .selectFrom('customer_contacts')
      .select('value')
      .where('location_id', '=', locationId)
      .where('customer_id', '=', customerId)
      .execute();
    return rows.map((p) => p.value);
  }

  async erase(input: {
    locationId: string;
    customerId: string;
    reason: ErasureReason;
    actor: { deviceId: string; employeeId: string };
  }): Promise<ErasureResult> {
    return this.db.transaction().execute(async (trx) => {
      const prior = await trx
        .selectFrom('privacy_erasures')
        .selectAll()
        .where('location_id', '=', input.locationId)
        .where('customer_id', '=', input.customerId)
        .executeTakeFirst();
      if (prior)
        return {
          customerId: input.customerId,
          ordersRedacted: prior.orders_redacted,
          erasedAt: prior.erased_at.toISOString(),
          alreadyErased: true,
        };
      const customer = await trx
        .selectFrom('customers')
        .select('version')
        .where('location_id', '=', input.locationId)
        .where('id', '=', input.customerId)
        .forUpdate()
        .executeTakeFirst();
      if (!customer) throw new PrivacyError('NOT_FOUND', 'Customer not found');
      // A new order for this customer waits for the lock above (orders link through the FK).
      const phones = await this.phonesOf(trx, input.locationId, input.customerId);
      const scope = await this.scope(trx, input.locationId, input.customerId, phones);
      const open = await this.lockOpen(trx, input.locationId, scope.all);
      if (open.length > 0)
        throw new PrivacyError(
          'ORDERS_OPEN',
          'Finish, settle or cancel this customer’s open orders before erasing them',
          open,
        );
      const ordersRedacted = await this.redact(
        trx,
        input.locationId,
        input.customerId,
        phones,
        scope,
      );
      const now = this.clock.now();
      await trx
        .insertInto('privacy_erasures')
        .values({
          id: this.ids.next(),
          location_id: input.locationId,
          customer_id: input.customerId,
          reason: input.reason,
          orders_redacted: ordersRedacted,
          device_id: input.actor.deviceId,
          employee_id: input.actor.employeeId,
          erased_at: now,
        })
        .execute();
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: input.locationId,
          occurred_at: now,
          actor_employee_id: input.actor.employeeId,
          device_id: input.actor.deviceId,
          action: 'CUSTOMER_ERASE',
          target_type: 'customer',
          target_id: input.customerId,
          reason: input.reason,
          request_id: null,
          details: JSON.stringify({ ordersRedacted }),
        })
        .execute();
      await OutboxQueue.enqueue(trx, {
        id: this.ids.next(),
        locationId: input.locationId,
        topic: `system.${input.locationId}`,
        eventType: 'customer.changed',
        payload: { customerId: input.customerId, version: customer.version + 1 },
        availableAt: now,
      });
      return {
        customerId: input.customerId,
        ordersRedacted,
        erasedAt: now.toISOString(),
        alreadyErased: false,
      };
    });
  }

  /**
   * Everything the hub holds about a customer, for a data request (export). Undefined when
   * there is no such customer. Read in one snapshot so the parts agree. Each order shows
   * what was recorded for this customer (its latest revision that carries them), never
   * another customer's details on the same order.
   */
  async export(locationId: string, customerId: string): Promise<CustomerExport | undefined> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const profile = await new CustomerStore(trx, this.clock, this.ids).read(
          trx,
          locationId,
          customerId,
        );
        if (!profile) return undefined;
        const phones = profile.details.phones.map((p) => p.number);
        const { all, exclusive } = await this.scope(trx, locationId, customerId, phones);
        const orders =
          all.length === 0
            ? []
            : (
                await sql<{
                  id: string;
                  display_number: number | null;
                  business_date: string | null;
                  fulfillment_type: string;
                  fulfillment_status: string;
                  payment_status: string;
                  total_cents: number | null;
                  created_at: Date;
                  snapshot: unknown;
                }>`
                  SELECT o.id, o.display_number, o.business_date::text AS business_date,
                    o.fulfillment_type, o.fulfillment_status, o.payment_status, o.total_cents,
                    o.created_at, r.snapshot
                  FROM orders o
                  LEFT JOIN LATERAL (
                    SELECT snapshot FROM order_revisions
                    WHERE order_id = o.id
                      AND (snapshot -> 'customer' ->> 'customerId' = ${customerId}
                        OR jsonb_typeof(snapshot -> 'customer') IS DISTINCT FROM 'object')
                    ORDER BY (snapshot -> 'customer' ->> 'customerId' = ${customerId}) DESC NULLS LAST,
                      revision DESC
                    LIMIT 1
                  ) r ON true
                  WHERE o.location_id = ${locationId} AND o.id = ANY(${all}::uuid[])
                  ORDER BY o.created_at`.execute(trx)
              ).rows;
        const aiCalls = await trx
          .selectFrom('ai_order_requests')
          .select(['order_id', 'caller_name', 'caller_phone', 'caller_address', 'created_at'])
          .where('location_id', '=', locationId)
          .where((eb) =>
            eb.or([
              ...(phones.length > 0 ? [eb('caller_phone', 'in', phones)] : []),
              ...(all.length > 0
                ? [
                    eb.and([
                      eb('order_id', 'in', all),
                      eb('caller_phone', 'is', null),
                      eb('caller_name', 'is not', null),
                    ]),
                  ]
                : []),
              eb.val(false),
            ]),
          )
          .orderBy('created_at')
          .execute();
        const calls =
          phones.length === 0
            ? []
            : (
                await sql<{ occurred_at: Date; line_label: string; caller: unknown }>`
                  SELECT occurred_at, line_label, caller FROM incoming_calls
                  WHERE location_id = ${locationId} AND caller ->> 'phone' = ANY(${phones}::text[])
                  ORDER BY occurred_at`.execute(trx)
              ).rows;
        // M7-T11 call transcripts (redacted lines as stored), reached exactly as erasure
        // reaches them: the AI request is on one of their own orders or from their number.
        const transcripts =
          phones.length === 0 && exclusive.length === 0
            ? []
            : (
                await sql<{
                  order_id: string;
                  lines: unknown;
                  stored_at: Date;
                  delete_after: Date;
                }>`
                  SELECT t.order_id, t.lines, t.stored_at, t.delete_after
                  FROM ai_transcripts t
                  JOIN ai_order_requests a ON a.order_id = t.order_id
                  WHERE t.location_id = ${locationId} AND a.location_id = ${locationId}
                    AND (a.order_id = ANY(${exclusive}::uuid[])
                      OR a.caller_phone = ANY(${phones}::text[]))
                  ORDER BY t.stored_at, t.order_id`.execute(trx)
              ).rows;
        return {
          exportedAt: this.clock.now().toISOString(),
          customer: profile,
          orders: orders.map((o) => {
            const snap = (o.snapshot ?? {}) as {
              customer?: unknown;
              delivery?: { location?: unknown } | null;
              fulfillment?: { note?: string };
              cart?: { lines?: { lineId?: unknown; note?: unknown }[] };
            };
            const itemNotes = (snap.cart?.lines ?? []).flatMap((l) =>
              typeof l.note === 'string' && l.note !== ''
                ? [{ lineId: typeof l.lineId === 'string' ? l.lineId : null, note: l.note }]
                : [],
            );
            return {
              orderId: o.id,
              displayNumber: o.display_number,
              businessDate: o.business_date,
              type: o.fulfillment_type,
              status: o.fulfillment_status,
              paymentStatus: o.payment_status,
              totalCents: o.total_cents,
              createdAt: o.created_at.toISOString(),
              recorded: {
                customer: snap.customer ?? null,
                deliveryLocation: snap.delivery?.location ?? null,
                note: snap.fulfillment?.note ?? null,
                itemNotes,
              },
            };
          }),
          aiCalls: aiCalls.map((a) => ({
            orderId: a.order_id,
            callerName: a.caller_name,
            callerPhone: a.caller_phone,
            callerAddress: a.caller_address ?? null,
            at: a.created_at.toISOString(),
          })),
          callerId: calls.map((c) => ({
            at: c.occurred_at.toISOString(),
            line: c.line_label,
            caller: c.caller,
          })),
          aiTranscripts: transcripts.map((t) => ({
            orderId: t.order_id,
            storedAt: t.stored_at.toISOString(),
            deleteAfter: t.delete_after.toISOString(),
            lines: t.lines as { speaker: 'CALLER' | 'AGENT'; text: string }[],
          })),
          loyalty: await loyaltyExportFor(trx, locationId, customerId),
          // Matched as erasure matches them: their numbers, or on their own orders.
          customerMessages: await customerMessagesExportFor(trx, locationId, phones, exclusive),
          // ADR-0019: every credit entry, with the reasons staff typed.
          customerCredits: await customerCreditsExportFor(trx, locationId, customerId),
        };
      });
  }

  /**
   * After a restore: apply every recorded erasure again (a dump from before an erasure brings
   * the data back). `extra` adds erasures recorded only outside the database (the register
   * file); they are written to the database register too, so a late save cannot bring the
   * customer back. Returns how many recorded customers were processed.
   */
  async reapply(
    locationId: string,
    extra: readonly { customerId: string; reason: ErasureReason; erasedAt?: string }[] = [],
  ): Promise<number> {
    const recorded = await this.db
      .selectFrom('privacy_erasures')
      .select('customer_id')
      .where('location_id', '=', locationId)
      .execute();
    const known = new Set(recorded.map((r) => r.customer_id));
    const ids = [...new Set([...known, ...extra.map((e) => e.customerId)])];
    for (const customerId of ids) {
      await this.db.transaction().execute(async (trx) => {
        const phones = await this.phonesOf(trx, locationId, customerId);
        const scope = await this.scope(trx, locationId, customerId, phones);
        const n = await this.redact(trx, locationId, customerId, phones, scope);
        const fromFile = extra.find((e) => e.customerId === customerId);
        if (!known.has(customerId) && fromFile !== undefined)
          await trx
            .insertInto('privacy_erasures')
            .values({
              id: this.ids.next(),
              location_id: locationId,
              customer_id: customerId,
              reason: fromFile.reason,
              orders_redacted: n,
              device_id: 'after-restore',
              employee_id: 'after-restore',
              erased_at: fromFile.erasedAt ?? this.clock.now(),
            })
            .onConflict((oc) => oc.columns(['location_id', 'customer_id']).doNothing())
            .execute();
      });
    }
    return ids.length;
  }

  /** The redaction itself, inside the caller's transaction. Returns the orders touched. */
  private async redact(
    trx: Db,
    locationId: string,
    customerId: string,
    phones: readonly string[],
    scope: Scope,
  ): Promise<number> {
    const addresses = await trx
      .selectFrom('customer_addresses')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('customer_id', '=', customerId)
      .execute();
    const { all, exclusive, shared } = scope;

    // The append-only trigger lets exactly this redaction through, in this transaction only.
    await sql`SELECT set_config('cassidys.privacy_redaction', 'on', true)`.execute(trx);
    if (exclusive.length > 0) {
      // Only this customer was ever on these orders: all of their history.
      await sql`
        UPDATE order_revisions SET snapshot = privacy_redact_order_json(snapshot)
        WHERE order_id = ANY(${exclusive}::uuid[])
          AND snapshot IS DISTINCT FROM privacy_redact_order_json(snapshot)`.execute(trx);
      await sql`
        UPDATE order_events SET payload = privacy_redact_order_json(payload)
        WHERE order_id = ANY(${exclusive}::uuid[])
          AND payload IS DISTINCT FROM privacy_redact_order_json(payload)`.execute(trx);
      await sql`
        UPDATE production_events e SET payload = privacy_redact_order_json(e.payload)
        FROM production_tickets t
        WHERE t.location_id = e.location_id AND t.id = e.ticket_id
          AND t.order_id = ANY(${exclusive}::uuid[])
          AND e.payload IS DISTINCT FROM privacy_redact_order_json(e.payload)`.execute(trx);
      await sql`
        UPDATE delivery_run_stops SET resolved_snapshot = privacy_redact_order_json(resolved_snapshot)
        WHERE order_id = ANY(${exclusive}::uuid[]) AND resolved_snapshot IS NOT NULL
          AND resolved_snapshot IS DISTINCT FROM privacy_redact_order_json(resolved_snapshot)`.execute(
        trx,
      );
      // Stored copies of printed tickets (the order note, an AI caller's name); a job still
      // waiting to print is left to print.
      await sql`
        UPDATE print_jobs j SET document = ${CLEARED_TICKET}::jsonb, updated_at = now()
        FROM production_tickets t
        WHERE t.location_id = j.location_id AND t.id = j.ticket_id
          AND t.order_id = ANY(${exclusive}::uuid[])
          AND j.status NOT IN ('QUEUED', 'SENDING')
          AND j.document IS DISTINCT FROM ${CLEARED_TICKET}::jsonb`.execute(trx);
      // Item notes in the current lines and kitchen items (history is covered above).
      await clearLineNotes(trx, exclusive);
      await trx
        .updateTable('ai_order_requests')
        .set({ caller_name: null, caller_phone: null, caller_address: null })
        .where('location_id', '=', locationId)
        .where('order_id', 'in', exclusive)
        .execute();
    }
    if (shared.length > 0) {
      // Another customer was on these orders too: only what carries this customer.
      await sql`
        UPDATE order_revisions SET snapshot = privacy_redact_order_json(snapshot)
        WHERE order_id = ANY(${shared}::uuid[])
          AND snapshot -> 'customer' ->> 'customerId' = ${customerId}
          AND snapshot IS DISTINCT FROM privacy_redact_order_json(snapshot)`.execute(trx);
      await sql`
        UPDATE order_events SET payload = privacy_redact_order_json(payload)
        WHERE order_id = ANY(${shared}::uuid[])
          AND (payload -> 'customer' ->> 'customerId' = ${customerId}
            OR payload -> 'delivery' ->> 'customerId' = ${customerId})
          AND payload IS DISTINCT FROM privacy_redact_order_json(payload)`.execute(trx);
      await sql`
        UPDATE production_events e SET payload = privacy_redact_order_json(e.payload)
        FROM production_tickets t, order_revisions r
        WHERE t.location_id = e.location_id AND t.id = e.ticket_id
          AND r.order_id = t.order_id AND r.revision = t.order_revision
          AND t.order_id = ANY(${shared}::uuid[])
          AND r.snapshot -> 'customer' ->> 'customerId' = ${customerId}
          AND e.payload IS DISTINCT FROM privacy_redact_order_json(e.payload)`.execute(trx);
      await sql`
        UPDATE delivery_run_stops SET resolved_snapshot = privacy_redact_order_json(resolved_snapshot)
        WHERE order_id = ANY(${shared}::uuid[]) AND resolved_snapshot IS NOT NULL
          AND resolved_snapshot -> 'customer' ->> 'customerId' = ${customerId}
          AND resolved_snapshot IS DISTINCT FROM privacy_redact_order_json(resolved_snapshot)`.execute(
        trx,
      );
      await sql`
        UPDATE print_jobs j SET document = ${CLEARED_TICKET}::jsonb, updated_at = now()
        FROM production_tickets t, order_revisions r
        WHERE t.location_id = j.location_id AND t.id = j.ticket_id
          AND r.order_id = t.order_id AND r.revision = t.order_revision
          AND t.order_id = ANY(${shared}::uuid[])
          AND r.snapshot -> 'customer' ->> 'customerId' = ${customerId}
          AND j.status NOT IN ('QUEUED', 'SENDING')
          AND j.document IS DISTINCT FROM ${CLEARED_TICKET}::jsonb`.execute(trx);
    }
    // Driver's slips carry the name, phone and address: cleared even while still waiting to
    // print (w67), on every order the customer appears in.
    await eraseDriverSlips(trx, locationId, all, CLEARED_TICKET);
    if (all.length > 0)
      await trx
        .updateTable('orders')
        .set({ customer_id: null })
        .where('location_id', '=', locationId)
        .where('customer_id', '=', customerId)
        .execute();
    await sql`SELECT set_config('cassidys.privacy_redaction', 'off', true)`.execute(trx);
    // Safe-retry answers that carry the customer (an order or a customer save), and those
    // kept under a scope that names them (a credit given or removed: its answer holds only
    // the entry and the balance, so the scope is what ties it to the customer).
    await sql`
      DELETE FROM idempotency_keys
      WHERE response_body::text LIKE ${`%${customerId}%`} OR scope LIKE ${`%${customerId}%`}`.execute(
      trx,
    );
    if (phones.length > 0) {
      await trx
        .updateTable('ai_order_requests')
        .set({ caller_name: null, caller_phone: null, caller_address: null })
        .where('location_id', '=', locationId)
        .where('caller_phone', 'in', phones)
        .execute();
      await sql`
        DELETE FROM incoming_calls WHERE location_id = ${locationId}
          AND caller ->> 'phone' = ANY(${phones}::text[])`.execute(trx);
    }
    // N-9: the street key and the older key with the unit, so a row an older hub stored for
    // this customer's flat goes too. A street key is shared by every unit of the building, so
    // a neighbour's cached position goes with it (looked up again on their next delivery).
    const hashes = addresses.flatMap(erasureHashes);
    if (hashes.length > 0)
      await trx
        .deleteFrom('geocode_cache')
        .where('location_id', '=', locationId)
        .where('address_hash', 'in', hashes)
        .execute();
    // M8-T10a: the loyalty consent log and points ledger (they reference the customer).
    await eraseLoyaltyFor(trx, locationId, customerId);
    // ADR-0019: the credit ledger, every kind (it references the customer).
    await eraseCustomerCreditsFor(trx, locationId, customerId);
    // M8-T07: order texts to their numbers or on their own orders.
    await eraseCustomerMessagesFor(trx, locationId, phones, exclusive, this.clock.now());
    for (const table of [
      'customer_preferences',
      'customer_addresses',
      'customer_contacts',
    ] as const)
      await trx
        .deleteFrom(table)
        .where('location_id', '=', locationId)
        .where('customer_id', '=', customerId)
        .execute();
    await trx
      .deleteFrom('customers')
      .where('location_id', '=', locationId)
      .where('id', '=', customerId)
      .execute();
    return all.length;
  }
}

interface StoredAddress {
  line1: string;
  line2: string;
  city: string;
  region: string;
  postal_code: string;
  country: string;
}
const geocodingFields = (a: StoredAddress) => ({
  line1: a.line1,
  line2: a.line2,
  city: a.city,
  region: a.region,
  postalCode: a.postal_code,
  country: a.country,
});
const sha256 = (key: string) => createHash('sha256').update(key).digest('hex');

/** The geocode cache key of a stored address (the writer: geocode-cache.ts + addressCacheKey). */
function addressHash(a: StoredAddress): string {
  return sha256(addressCacheKey(geocodingFields(a)));
}

/** Every cache key a stored answer for the address may be under (addressCacheKeysForErasure). */
function erasureHashes(a: StoredAddress): string[] {
  return addressCacheKeysForErasure(geocodingFields(a)).map(sha256);
}

/** One line of the erasure register file. */
export interface RegisterEntry {
  customerId: string;
  reason: ErasureReason;
  erasedAt?: string;
}

/** The line written to the register file for one erasure: ids, reason code and time only. */
export function privacyRegisterLine(locationId: string, entry: Required<RegisterEntry>): string {
  return `${JSON.stringify({ locationId, ...entry })}\n`;
}

/**
 * The erasure register file (PRIVACY_REGISTER_FILE): one JSON line per erasure. Returns the
 * erasures per location; lines that are not a register entry are skipped (and counted).
 */
export function parsePrivacyRegister(text: string): {
  byLocation: Map<string, RegisterEntry[]>;
  skipped: number;
} {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const byLocation = new Map<string, RegisterEntry[]>();
  let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    try {
      const entry = JSON.parse(line) as {
        locationId?: unknown;
        customerId?: unknown;
        reason?: unknown;
        erasedAt?: unknown;
      };
      if (
        typeof entry.locationId === 'string' &&
        typeof entry.customerId === 'string' &&
        uuid.test(entry.locationId) &&
        uuid.test(entry.customerId)
      ) {
        const reason: ErasureReason =
          entry.reason === 'OWNER_DECISION' ? 'OWNER_DECISION' : 'CUSTOMER_REQUEST';
        const erasedAt =
          typeof entry.erasedAt === 'string' && !Number.isNaN(Date.parse(entry.erasedAt))
            ? new Date(entry.erasedAt).toISOString()
            : undefined;
        byLocation.set(entry.locationId, [
          ...(byLocation.get(entry.locationId) ?? []),
          { customerId: entry.customerId, reason, ...(erasedAt === undefined ? {} : { erasedAt }) },
        ]);
        continue;
      }
    } catch {
      // counted below
    }
    skipped++;
  }
  return { byLocation, skipped };
}

export interface PrivacySweepResult {
  callerIdDeleted: number;
  aiCallersCleared: number;
  geocodesDeleted: number;
  retryAnswersDeleted: number;
  /** M8-T07: order-text queue rows older than `messageRetentionDays`. */
  customerMessagesDeleted: number;
  /** Shift-plan and time-off notes cleared `planningNoteRetentionDays` after they ended. */
  planningNotesCleared: number;
  /** Support S0: resolved support incidents removed 90 days after they were resolved. */
  supportIncidentsDeleted: number;
}

/** Staff planning notes are kept this long after the shift or time off ended. */
export const PLANNING_NOTE_RETENTION_DAYS = 90;

/**
 * Clears the free-text note of planned shifts and dated time off that ended before `before`.
 * A time-off note may hold a health reason; the rows stay as the schedule's history. Ends are
 * the shop's local wall clock: a shift whose end is at or before its start ends the next day,
 * all-day time off ends at the next midnight. Weekly unavailability never ends, so it keeps
 * its note. (The plan's change log, `shift_plan_edits`, is append-only and not touched here.)
 */
async function sweepPlanningNotes(db: Db, before: Date): Promise<number> {
  const shifts = await sql`
    UPDATE planned_shifts s SET note = NULL
    FROM locations l
    WHERE l.id = s.location_id AND s.note IS NOT NULL
      AND ((s.work_date + s.end_time::time)
        + CASE WHEN s.end_time <= s.start_time THEN interval '1 day' ELSE interval '0' END)
        AT TIME ZONE l.timezone < ${before}`.execute(db);
  const off = await sql`
    UPDATE employee_unavailability u SET note = NULL
    FROM locations l
    WHERE l.id = u.location_id AND u.note IS NOT NULL AND u.on_date IS NOT NULL
      AND (CASE
        WHEN u.end_time IS NULL THEN u.on_date + interval '1 day'
        WHEN u.end_time <= u.start_time THEN u.on_date + u.end_time::time + interval '1 day'
        ELSE u.on_date + u.end_time::time
      END) AT TIME ZONE l.timezone < ${before}`.execute(db);
  return Number(shifts.numAffectedRows ?? 0n) + Number(off.numAffectedRows ?? 0n);
}

const inTransaction = <T>(db: Db, run: (trx: Db) => Promise<T>): Promise<T> =>
  db.isTransaction ? run(db) : db.transaction().execute(run);

/** Orders per statement, so a long backlog never builds one huge parameter list. */
const SWEEP_BATCH = 500;

/**
 * The AI and web callers past retention, with what they typed into their orders. For each
 * caller row whose order is closed (as erasure counts closed), in this transaction: the order
 * note keeps only the shop's words, item notes go (history through the redaction guard,
 * current lines and kitchen items directly), stored copies of printed tickets are cleared,
 * then the name, number and address are cleared (the transcript follows, by trigger). A row
 * whose order is still open is left as it is for a later run: clearing it first would leave
 * the typed text in the order where nothing could find it again. Returns rows cleared.
 */
async function sweepCallers(trx: Db, before: Date): Promise<number> {
  const due = await sql<{ order_id: string; fulfillment_status: string; payment_status: string }>`
    SELECT a.order_id, o.fulfillment_status, o.payment_status
    FROM ai_order_requests a
    JOIN orders o ON o.location_id = a.location_id AND o.id = a.order_id
    WHERE a.created_at < ${before}
      AND (a.caller_name IS NOT NULL OR a.caller_phone IS NOT NULL OR a.caller_address IS NOT NULL)
    ORDER BY o.id
    FOR UPDATE OF a, o`.execute(trx);
  const closed = due.rows.filter((o) => !isOpen(o)).map((o) => o.order_id);
  let cleared = 0;
  for (let i = 0; i < closed.length; i += SWEEP_BATCH) {
    const ids = closed.slice(i, i + SWEEP_BATCH);
    // The append-only trigger lets exactly this redaction through, in this transaction only.
    await sql`SELECT set_config('cassidys.privacy_redaction', 'on', true)`.execute(trx);
    await sql`
      UPDATE order_revisions SET snapshot = privacy_redact_typed_text_json(snapshot)
      WHERE order_id = ANY(${ids}::uuid[])
        AND snapshot IS DISTINCT FROM privacy_redact_typed_text_json(snapshot)`.execute(trx);
    await sql`
      UPDATE order_events SET payload = privacy_redact_typed_text_json(payload)
      WHERE order_id = ANY(${ids}::uuid[])
        AND payload IS DISTINCT FROM privacy_redact_typed_text_json(payload)`.execute(trx);
    await sql`
      UPDATE production_events e SET payload = privacy_redact_typed_text_json(e.payload)
      FROM production_tickets t
      WHERE t.location_id = e.location_id AND t.id = e.ticket_id
        AND t.order_id = ANY(${ids}::uuid[])
        AND e.payload IS DISTINCT FROM privacy_redact_typed_text_json(e.payload)`.execute(trx);
    await sql`SELECT set_config('cassidys.privacy_redaction', 'off', true)`.execute(trx);
    await clearLineNotes(trx, ids);
    // A printed ticket cannot be split into the shop's words and the customer's: the stored
    // copy goes. A job still waiting to print is left to print, as erasure does.
    await sql`
      UPDATE print_jobs j SET document = ${SWEPT_TICKET}::jsonb, updated_at = now()
      FROM production_tickets t
      WHERE t.location_id = j.location_id AND t.id = j.ticket_id
        AND t.order_id = ANY(${ids}::uuid[])
        AND j.status NOT IN ('QUEUED', 'SENDING')
        AND j.document IS DISTINCT FROM ${SWEPT_TICKET}::jsonb`.execute(trx);
    const r = await trx
      .updateTable('ai_order_requests')
      .set({ caller_name: null, caller_phone: null, caller_address: null })
      .where('order_id', 'in', ids)
      .executeTakeFirst();
    cleared += Number(r.numUpdatedRows);
  }
  return cleared;
}

/**
 * M10-T08 retention sweep (docs/security/PRIVACY.md; periods Q-52). Short-lived personal
 * records only: the caller-ID log and, after `callerRetentionDays`, the AI or web caller's
 * name, number and address together with what they typed into a closed order (`sweepCallers`),
 * stale map lookups for addresses no customer has any more, safe-retry answers once expired,
 * order-text queue rows after `messageRetentionDays` (30), and staff shift-plan and time-off
 * notes after `planningNoteRetentionDays` (90, `sweepPlanningNotes`), and support incidents
 * resolved over 90 days ago (`SupportIncidentStore.pruneSupport`, operational data: open ones
 * stay however old). Never an order's lines, money or status, nor a payment. Safe to run often
 * and from two hubs at once.
 */
export async function privacySweep(
  db: Db,
  options: {
    now: Date;
    callerRetentionDays: number;
    messageRetentionDays?: number;
    planningNoteRetentionDays?: number;
  },
): Promise<PrivacySweepResult> {
  const days = options.callerRetentionDays;
  if (!Number.isInteger(days) || days < 1) throw new Error('callerRetentionDays must be ≥ 1');
  const messageDays = options.messageRetentionDays ?? CUSTOMER_MESSAGE_RETENTION_DAYS;
  if (!Number.isInteger(messageDays) || messageDays < 1)
    throw new Error('messageRetentionDays must be ≥ 1');
  const planningDays = options.planningNoteRetentionDays ?? PLANNING_NOTE_RETENTION_DAYS;
  if (!Number.isInteger(planningDays) || planningDays < 1)
    throw new Error('planningNoteRetentionDays must be ≥ 1');
  const before = new Date(options.now.getTime() - days * 86_400_000);
  const calls = await db
    .deleteFrom('incoming_calls')
    .where('received_at', '<', before)
    .executeTakeFirst();
  const aiCallersCleared = await inTransaction(db, (trx) => sweepCallers(trx, before));
  // A stale lookup is still the hub's last-known position for an address while the map service
  // is away (geocoding.ts), so only lookups for addresses no customer has any more go.
  const kept = new Set(
    (
      await db
        .selectFrom('customer_addresses')
        .select(['location_id', 'line1', 'line2', 'city', 'region', 'postal_code', 'country'])
        .execute()
    ).map((a) => `${a.location_id}|${addressHash(a)}`),
  );
  const stale = await db
    .selectFrom('geocode_cache')
    .select(['location_id', 'address_hash'])
    .where('fresh_until', '<', options.now)
    .execute();
  const orphans = stale.filter((g) => !kept.has(`${g.location_id}|${g.address_hash}`));
  let geocodesDeleted = 0;
  for (const g of orphans) {
    const r = await db
      .deleteFrom('geocode_cache')
      .where('location_id', '=', g.location_id)
      .where('address_hash', '=', g.address_hash)
      .where('fresh_until', '<', options.now)
      .executeTakeFirst();
    geocodesDeleted += Number(r.numDeletedRows);
  }
  const retries = await db
    .deleteFrom('idempotency_keys')
    .where('expires_at', '<', options.now)
    .executeTakeFirst();
  return {
    callerIdDeleted: Number(calls.numDeletedRows),
    aiCallersCleared,
    geocodesDeleted,
    retryAnswersDeleted: Number(retries.numDeletedRows),
    customerMessagesDeleted: await sweepCustomerMessages(db, options.now, messageDays),
    planningNotesCleared: await sweepPlanningNotes(
      db,
      new Date(options.now.getTime() - planningDays * 86_400_000),
    ),
    // Pruning makes no ids; the generator is only there because the store takes one.
    supportIncidentsDeleted: (
      await new SupportIncidentStore(db, systemIdGen).pruneSupport(options.now)
    ).incidents,
  };
}
