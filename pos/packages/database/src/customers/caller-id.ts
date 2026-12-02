import {
  IncomingCallInputSchema,
  IncomingCallSchema,
  type IncomingCall,
  type IncomingCallInput,
  type OrderActor,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Selectable } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OutboxQueue } from '../outbox/queue';

export class CallerIdConflictError extends Error {
  constructor() {
    super('This source call identifier already has different content');
  }
}
export class CallerIdTimeError extends Error {
  constructor() {
    super('Call time is too far in the future');
  }
}

function callFrom(row: Selectable<Database['incoming_calls']>): IncomingCall {
  return IncomingCallSchema.parse({
    id: row.id,
    locationId: row.location_id,
    source: row.source,
    externalId: row.external_id,
    lineLabel: row.line_label,
    occurredAt: row.occurred_at.toISOString(),
    receivedAt: row.received_at.toISOString(),
    caller: row.caller,
  });
}

export class CallerIdStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async receive(
    locationId: string,
    raw: IncomingCallInput,
    actor: OrderActor,
  ): Promise<IncomingCall> {
    const input = IncomingCallInputSchema.parse(raw);
    const now = this.clock.now();
    const occurred = new Date(input.occurredAt);
    if (occurred.getTime() > now.getTime() + 60_000) throw new CallerIdTimeError();
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('incoming_calls')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          source: 'SIMULATOR',
          external_id: input.externalId,
          line_label: input.lineLabel,
          occurred_at: occurred,
          received_at: now,
          caller: JSON.stringify(input.caller),
          device_id: actor.deviceId,
          employee_id: actor.employeeId,
        })
        .onConflict((oc) => oc.columns(['location_id', 'source', 'external_id']).doNothing())
        .returningAll()
        .executeTakeFirst();
      if (row) {
        await OutboxQueue.enqueue(trx, {
          id: this.ids.next(),
          locationId,
          topic: `calls.${locationId}`,
          eventType: 'caller-id.received',
          payload: { callId: row.id },
        });
        return callFrom(row);
      }
      // READ COMMITTED sees the winning insert after the unique-index wait above.
      const previous = callFrom(
        await trx
          .selectFrom('incoming_calls')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('source', '=', 'SIMULATOR')
          .where('external_id', '=', input.externalId)
          .executeTakeFirstOrThrow(),
      );
      if (
        previous.lineLabel !== input.lineLabel ||
        previous.occurredAt !== occurred.toISOString() ||
        JSON.stringify(previous.caller) !== JSON.stringify(input.caller)
      )
        throw new CallerIdConflictError();
      return previous;
    });
  }

  async get(locationId: string, id: string): Promise<IncomingCall | undefined> {
    const row = await this.db
      .selectFrom('incoming_calls')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? callFrom(row) : undefined;
  }

  async recent(locationId: string) {
    const rows = await this.db
      .selectFrom('incoming_calls')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('occurred_at', '>', new Date(this.clock.now().getTime() - 300_000))
      .orderBy('occurred_at', 'desc')
      .orderBy('id', 'desc')
      .limit(21)
      .execute();
    return { calls: rows.slice(0, 20).map(callFrom), truncated: rows.length > 20 };
  }

  async matches(call: IncomingCall) {
    if (call.caller.kind !== 'NUMBER') return { customers: [], truncated: false };
    const rows = await this.db
      .selectFrom('customers as c')
      .innerJoin('customer_contacts as p', 'p.customer_id', 'c.id')
      .select(['c.id', 'c.name', 'c.version'])
      .distinct()
      .where('c.location_id', '=', call.locationId)
      .where('p.location_id', '=', call.locationId)
      .where('p.kind', '=', 'PHONE')
      .where('p.value', '=', call.caller.phone)
      .orderBy('c.name')
      .orderBy('c.id')
      .limit(21)
      .execute();
    return { customers: rows.slice(0, 20), truncated: rows.length > 20 };
  }
}
