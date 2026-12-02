import {
  KitchenOrderSchema,
  PricedLineSchema,
  type KitchenAction,
  type KitchenQueue,
  type OrderActor,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import { sql, type ExpressionBuilder, type Transaction } from 'kysely';
import type { Db } from '../db';
import { OutboxQueue } from '../outbox/queue';
import type { Database } from '../schema';

/** Marks the "Got it" (a START event) that acknowledges a cancelled ticket. */
const ACK_CANCELLED = 'CANCELLED';
type TicketScope = ExpressionBuilder<Database & { t: Database['production_tickets'] }, 't'>;
/** The acknowledgement events of ticket `t` (at most one is ever written). */
const cancelAcks = (eb: TicketScope) =>
  eb
    .selectFrom('production_events as a')
    .whereRef('a.ticket_id', '=', 't.id')
    .where('a.type', '=', 'STARTED')
    .where(sql<string>`a.payload->>'acknowledged'`, '=', ACK_CANCELLED);

export class KitchenError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'CONFLICT' | 'KEY_REUSED',
    message: string,
  ) {
    super(message);
  }
}
export class KitchenStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}
  /**
   * Q-91: where an order stands with the kitchen, read from the newest ticket at each of
   * its stations. `allBumped` is true when at least one is done and none is still to make:
   * a ticket nobody bumps (a station that prints, with no screen in front of it) keeps it
   * false, so such an order is marked Ready by hand, as before. A cancelled ticket is not
   * waited for.
   */
  async orderProgress(
    locationId: string,
    ticketId: string,
  ): Promise<{ orderId: string; allBumped: boolean } | undefined> {
    const ticket = await this.db
      .selectFrom('production_tickets')
      .select('order_id')
      .where('location_id', '=', locationId)
      .where('id', '=', ticketId)
      .executeTakeFirst();
    if (!ticket) return undefined;
    const newest = await this.db
      .selectFrom('production_tickets')
      .select(['station_id', 'status'])
      .distinctOn('station_id')
      .where('location_id', '=', locationId)
      .where('order_id', '=', ticket.order_id)
      .where('purpose', '=', 'PRODUCTION')
      .orderBy('station_id')
      .orderBy('order_revision', 'desc')
      .execute();
    return {
      orderId: ticket.order_id,
      allBumped:
        newest.some((t) => t.status === 'DONE') &&
        newest.every((t) => t.status === 'DONE' || t.status === 'CANCELLED'),
    };
  }
  async stations(locationId: string) {
    return this.db
      .selectFrom('kitchen_stations')
      .select(['id', 'name', 'mode'])
      .where('location_id', '=', locationId)
      .where('enabled', '=', true)
      .orderBy('sort')
      .orderBy('name')
      .execute();
  }
  async queue(locationId: string, stationId: string): Promise<KitchenQueue> {
    const station = await this.db
      .selectFrom('kitchen_stations')
      .select(['id', 'name'])
      .where('id', '=', stationId)
      .where('location_id', '=', locationId)
      .where('enabled', '=', true)
      .executeTakeFirst();
    if (!station) throw new KitchenError('NOT_FOUND', 'Kitchen station not found');
    const location = await this.db
      .selectFrom('locations')
      .select('timezone')
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const since = new Date(this.clock.now().getTime() - 86400000);
    // Only orders with a ticket the screen could show (open, or touched in the last day) are
    // looked at, so the station's whole history is not read on every refresh. Each such order's
    // latest revision is still taken from all of its tickets: bounding that step instead could
    // show an older open revision of an order whose newest ticket was closed days ago. The
    // outer filter then applies to the latest ticket exactly as before.
    const recentOrders = this.db
      .selectFrom('production_tickets')
      .select('order_id')
      .where('location_id', '=', locationId)
      .where('station_id', '=', stationId)
      .where('purpose', '=', 'PRODUCTION')
      .where((eb) =>
        eb.or([eb('status', 'in', ['QUEUED', 'IN_PROGRESS']), eb('updated_at', '>=', since)]),
      );
    const latest = this.db
      .selectFrom('production_tickets')
      .select('id')
      .distinctOn('order_id')
      .where('location_id', '=', locationId)
      .where('station_id', '=', stationId)
      .where('purpose', '=', 'PRODUCTION')
      .where('order_id', 'in', recentOrders)
      .orderBy('order_id')
      .orderBy('order_revision', 'desc');
    const rows = await this.db
      .selectFrom('production_tickets as t')
      .innerJoin('production_events as e', (join) =>
        join.onRef('e.ticket_id', '=', 't.id').on('e.seq', '=', 1),
      )
      .selectAll('t')
      .select('e.payload')
      // A3-01: an edited order keeps its place and age: its first ticket at this station.
      // (An index on production_tickets(order_id, station_id, purpose, fired_at) would make
      // this a lookup; the existing unique key on (order_id, station_id, ...) already narrows it.)
      .select((eb) =>
        eb
          .selectFrom('production_tickets as f')
          .select((f) => f.fn.min('f.fired_at').as('first'))
          .whereRef('f.order_id', '=', 't.order_id')
          .whereRef('f.station_id', '=', 't.station_id')
          .whereRef('f.purpose', '=', 't.purpose')
          .as('first_fired_at'),
      )
      .select((eb) =>
        cancelAcks(eb)
          .select((a) => a.fn.min('a.occurred_at').as('at'))
          .as('acknowledged_at'),
      )
      .where('t.id', 'in', latest)
      .where((eb) =>
        eb.or([eb('t.status', 'in', ['QUEUED', 'IN_PROGRESS']), eb('t.updated_at', '>=', since)]),
      )
      // A3-07: a cancelled ticket stays where it was until a cook acknowledges it.
      .orderBy(
        (eb) =>
          eb.or([
            eb('t.status', 'in', ['QUEUED', 'IN_PROGRESS']),
            eb.and([
              eb('t.status', '=', 'CANCELLED'),
              eb.not(eb.exists(cancelAcks(eb).select('a.id'))),
            ]),
          ]),
        'desc',
      )
      .orderBy('first_fired_at')
      .orderBy('t.id')
      .limit(501)
      .execute();
    const page = rows.slice(0, 500);
    const items = page.length
      ? await this.db
          .selectFrom('production_items')
          .selectAll()
          .where(
            'ticket_id',
            'in',
            page.map((t) => t.id),
          )
          .orderBy('position')
          .execute()
      : [];
    const tickets = page.map((row) => ({
      id: row.id,
      orderId: row.order_id,
      stationId: row.station_id,
      revision: row.order_revision,
      version: row.version,
      kind: row.kind,
      status: row.status,
      firedAt: row.fired_at.toISOString(),
      firstFiredAt: new Date(row.first_fired_at ?? row.fired_at).toISOString(),
      acknowledgedAt:
        row.status === 'CANCELLED' && row.acknowledged_at
          ? new Date(row.acknowledged_at).toISOString()
          : null,
      promisedAt: row.promised_at?.toISOString() ?? null,
      timeZone: location.timezone,
      completedAt: row.completed_at?.toISOString() ?? null,
      order: KitchenOrderSchema.parse((row.payload as { order: unknown }).order),
      changes: items
        .filter((i) => i.ticket_id === row.id)
        .map((i) => ({
          lineId: i.line_id,
          quantity: i.quantity,
          action: i.action,
          kitchen: PricedLineSchema.shape.kitchen.parse(i.kitchen),
        })),
    }));
    const counts = new Map<string, number>();
    for (const ticket of tickets.filter((t) => t.status === 'QUEUED' || t.status === 'IN_PROGRESS'))
      for (const line of ticket.order.lines)
        counts.set(line.kitchen.name, (counts.get(line.kitchen.name) ?? 0) + line.quantity);
    return {
      station,
      serverTime: this.clock.nowIso(),
      truncated: rows.length > 500,
      tickets,
      allDay: [...counts]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([label, quantity]) => ({ label, quantity })),
    };
  }
  async act(input: KitchenAction & { locationId: string; key: string; actor: OrderActor }) {
    if (!input.key.trim()) throw new KitchenError('CONFLICT', 'Kitchen event key required');
    return this.db.transaction().execute(async (trx) => {
      const observed = await trx
        .selectFrom('production_tickets')
        .select('order_id')
        .where('id', '=', input.ticketId)
        .where('location_id', '=', input.locationId)
        .where('purpose', '=', 'PRODUCTION')
        .executeTakeFirst();
      if (!observed) throw new KitchenError('NOT_FOUND', 'Kitchen ticket not found');
      // Serializes against order edits/cancellations that create new kitchen revisions.
      await trx
        .selectFrom('orders')
        .select('id')
        .where('id', '=', observed.order_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const ticket = await trx
        .selectFrom('production_tickets')
        .selectAll()
        .where('id', '=', input.ticketId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const previous = await trx
        .selectFrom('production_events')
        .select(['payload', 'device_id', 'employee_id'])
        .where('ticket_id', '=', ticket.id)
        .where('idempotency_key', '=', input.key)
        .executeTakeFirst();
      if (previous) {
        const payload = previous.payload as {
          action: string;
          expectedVersion: number;
          result: { ticketId: string; status: string; version: number };
        };
        if (
          payload.action !== input.action ||
          payload.expectedVersion !== input.expectedVersion ||
          previous.device_id !== input.actor.deviceId ||
          previous.employee_id !== input.actor.employeeId
        )
          throw new KitchenError('KEY_REUSED', 'Kitchen event key already used');
        return payload.result;
      }
      if (ticket.status === 'CANCELLED') {
        // A3-07: "Got it" (START) on a cancelled ticket acknowledges it; nothing else applies.
        if (input.action !== 'START')
          throw new KitchenError('CONFLICT', 'Cancelled ticket cannot change');
        return this.acknowledgeCancelled(trx, ticket, input);
      }
      const newer = await trx
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', ticket.order_id)
        .where('station_id', '=', ticket.station_id)
        .where('purpose', '=', 'PRODUCTION')
        .where('order_revision', '>', ticket.order_revision)
        .executeTakeFirst();
      if (newer) throw new KitchenError('CONFLICT', 'Ticket superseded; refresh the station');
      if (ticket.version !== input.expectedVersion)
        throw new KitchenError('CONFLICT', 'Ticket version changed; refresh the station');
      if (
        (input.action === 'START' && ticket.status !== 'QUEUED') ||
        (input.action === 'BUMP' && !['QUEUED', 'IN_PROGRESS'].includes(ticket.status)) ||
        (input.action === 'RECALL' && ticket.status !== 'DONE')
      )
        throw new KitchenError('CONFLICT', 'Kitchen action is not valid for this state');
      // R-08: a change after the kitchen started is acknowledged (START, "Got it") first.
      if (input.action === 'BUMP' && ticket.kind === 'MODIFIED' && ticket.status === 'QUEUED')
        throw new KitchenError(
          'CONFLICT',
          'This order changed: read the changes and tap Got it before bumping',
        );
      const status =
        input.action === 'BUMP' ? 'DONE' : input.action === 'START' ? 'IN_PROGRESS' : 'QUEUED';
      const version = ticket.version + 1,
        now = this.clock.now();
      const result = { ticketId: ticket.id, status, version };
      const last = await trx
        .selectFrom('production_events')
        .select((eb) => eb.fn.max<number | null>('seq').as('seq'))
        .where('ticket_id', '=', ticket.id)
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('production_events')
        .values({
          id: this.ids.next(),
          location_id: input.locationId,
          ticket_id: ticket.id,
          seq: (last.seq ?? 0) + 1,
          type:
            input.action === 'BUMP' ? 'BUMPED' : input.action === 'START' ? 'STARTED' : 'RECALLED',
          payload: JSON.stringify({
            action: input.action,
            expectedVersion: input.expectedVersion,
            result,
          }),
          idempotency_key: input.key,
          device_id: input.actor.deviceId,
          employee_id: input.actor.employeeId,
          occurred_at: now,
        })
        .execute();
      await trx
        .updateTable('production_tickets')
        .set({ status, version, completed_at: status === 'DONE' ? now : null, updated_at: now })
        .where('id', '=', ticket.id)
        .execute();
      await OutboxQueue.enqueue(trx, {
        id: this.ids.next(),
        locationId: input.locationId,
        topic: `kitchen.${ticket.station_id}`,
        eventType: 'production.changed',
        payload: { ...result, stationId: ticket.station_id, orderId: ticket.order_id },
        availableAt: now,
      });
      return result;
    });
  }
  /**
   * Records who acknowledged a cancelled ticket, once: a second cook's tap (another key, maybe
   * an older version) gets the same answer and writes nothing.
   */
  private async acknowledgeCancelled(
    trx: Transaction<Database>,
    ticket: { id: string; station_id: string; order_id: string; version: number },
    input: KitchenAction & { locationId: string; key: string; actor: OrderActor },
  ) {
    const done = await trx
      .selectFrom('production_tickets as t')
      .where('t.id', '=', ticket.id)
      .where((eb) => eb.exists(cancelAcks(eb).select('a.id')))
      .select('t.id')
      .executeTakeFirst();
    if (done) return { ticketId: ticket.id, status: 'CANCELLED' as const, version: ticket.version };
    const version = ticket.version + 1,
      now = this.clock.now();
    const result = { ticketId: ticket.id, status: 'CANCELLED' as const, version };
    const last = await trx
      .selectFrom('production_events')
      .select((eb) => eb.fn.max<number | null>('seq').as('seq'))
      .where('ticket_id', '=', ticket.id)
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('production_events')
      .values({
        id: this.ids.next(),
        location_id: input.locationId,
        ticket_id: ticket.id,
        seq: (last.seq ?? 0) + 1,
        type: 'STARTED',
        payload: JSON.stringify({
          action: input.action,
          expectedVersion: input.expectedVersion,
          result,
          acknowledged: ACK_CANCELLED,
        }),
        idempotency_key: input.key,
        device_id: input.actor.deviceId,
        employee_id: input.actor.employeeId,
        occurred_at: now,
      })
      .execute();
    // Status stays CANCELLED; the new updated_at keeps it on the Finished list for a day.
    await trx
      .updateTable('production_tickets')
      .set({ version, updated_at: now })
      .where('id', '=', ticket.id)
      .execute();
    await OutboxQueue.enqueue(trx, {
      id: this.ids.next(),
      locationId: input.locationId,
      topic: `kitchen.${ticket.station_id}`,
      eventType: 'production.changed',
      payload: { ...result, stationId: ticket.station_id, orderId: ticket.order_id },
      availableAt: now,
    });
    return result;
  }
}
