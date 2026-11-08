import { OrderSnapshotSchema, type OrderActor, type OrderSnapshot } from '@cassidys/contracts';
import { localDateTime, type Clock, type IdGen } from '@cassidys/domain';
import type { Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OutboxQueue } from '../outbox/queue';
import { routeProduction } from './routing';

export async function enqueueScheduledPaper(
  trx: Transaction<Database>,
  snapshot: OrderSnapshot,
  now: Date,
  ids: IdGen,
): Promise<void> {
  if (snapshot.fulfillmentStatus === 'DRAFT') return;
  if (!snapshot.fulfillment.scheduledAt) {
    const previous = await trx
      .selectFrom('production_tickets')
      .select('id')
      .where('order_id', '=', snapshot.id)
      .where('purpose', '=', 'SCHEDULED_PAPER')
      .executeTakeFirst();
    if (!previous) return;
  }
  await trx
    .selectFrom('locations')
    .select('id')
    .where('id', '=', snapshot.locationId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  await OutboxQueue.enqueue(trx, {
    id: ids.next(),
    locationId: snapshot.locationId,
    topic: `schedule.${snapshot.locationId}`,
    eventType: 'order.paper_due',
    payload: { orderId: snapshot.id },
    availableAt: now,
  });
}

/** First successful staff sign-in opens a local calendar day. No hardware I/O in sign-in. */
export class ScheduledPaperStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async openDay(locationId: string, actor: OrderActor): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const location = await trx
        .selectFrom('locations')
        .select('timezone')
        .where('id', '=', locationId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const now = this.clock.now(),
        day = localDateTime(now, location.timezone).date;
      const opening = await trx
        .insertInto('kitchen_day_openings')
        .values({
          location_id: locationId,
          calendar_date: day,
          opened_at: now,
          device_id: actor.deviceId,
          employee_id: actor.employeeId,
        })
        .onConflict((oc) => oc.columns(['location_id', 'calendar_date']).doNothing())
        .returning('calendar_date')
        .executeTakeFirst();
      if (!opening) return;
      // The opening and all initial commands commit together. Concurrent submits enqueue their own command.
      const orders = await trx
        .selectFrom('orders')
        .select(['id', 'scheduled_at'])
        .where('location_id', '=', locationId)
        .where('fulfillment_status', 'in', ['ACCEPTED', 'IN_PRODUCTION', 'READY'])
        .where('scheduled_at', 'is not', null)
        .execute();
      for (const order of orders) {
        if (!order.scheduled_at || localDateTime(order.scheduled_at, location.timezone).date > day)
          continue;
        await OutboxQueue.enqueue(trx, {
          id: this.ids.next(),
          locationId,
          topic: `schedule.${locationId}`,
          eventType: 'order.paper_due',
          payload: { orderId: order.id },
          availableAt: now,
        });
      }
    });
  }

  async release(locationId: string, orderId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('orders as o')
        .innerJoin('order_revisions as r', (join) =>
          join.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
        )
        .select('r.snapshot')
        .where('o.id', '=', orderId)
        .where('o.location_id', '=', locationId)
        .forUpdate('o')
        .executeTakeFirst();
      if (!row) return;
      const snapshot = OrderSnapshotSchema.parse(row.snapshot);
      const previous = await trx
        .selectFrom('production_tickets')
        .select(['id', 'order_revision'])
        .where('order_id', '=', orderId)
        .where('purpose', '=', 'SCHEDULED_PAPER')
        .orderBy('order_revision', 'desc')
        .executeTakeFirst();
      const now = this.clock.now();
      if (previous) {
        const events = await trx
          .selectFrom('order_events')
          .select('type')
          .where('order_id', '=', orderId)
          .where('revision', '>', previous.order_revision)
          .execute();
        // Paper already exists. Pure lifecycle progress does not change its food,
        // even across retry/reassignment before this delayed command runs. Real
        // edits and cancellation still route from the latest locked snapshot.
        const progressOnly = new Set([
          'OrderFired',
          'OrderReady',
          'OrderOutForDelivery',
          'OrderDelivered',
          'OrderCompleted',
          'OrderDeliveryFailed',
          'OrderDeliveryRetryAuthorized',
        ]);
        if (events.every((event) => progressOnly.has(event.type))) return;
      }
      if (!previous) {
        if (
          !['ACCEPTED', 'IN_PRODUCTION', 'READY'].includes(snapshot.fulfillmentStatus) ||
          !snapshot.fulfillment.scheduledAt
        )
          return;
        const location = await trx
          .selectFrom('locations')
          .select('timezone')
          .where('id', '=', locationId)
          .executeTakeFirstOrThrow();
        const day = localDateTime(now, location.timezone).date;
        if (localDateTime(new Date(snapshot.fulfillment.scheduledAt), location.timezone).date > day)
          return;
        const opened = await trx
          .selectFrom('kitchen_day_openings')
          .select('calendar_date')
          .where('location_id', '=', locationId)
          .where('calendar_date', '=', day)
          .executeTakeFirst();
        if (!opened) return;
      }
      // Read the latest locked revision so delayed commands cannot print stale items or revive a cancellation.
      await routeProduction(
        trx,
        {
          snapshot,
          events:
            snapshot.fulfillmentStatus === 'CANCELLED'
              ? [{ type: 'OrderCancelled', reason: 'Scheduled order cancelled' }]
              : [],
          actor: { deviceId: 'hub-scheduler', employeeId: null },
          occurredAt: now,
        },
        now,
        this.ids,
        'SCHEDULED_PAPER',
      );
    });
  }
}
