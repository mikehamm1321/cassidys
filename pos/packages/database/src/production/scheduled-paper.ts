import { OrderSnapshotSchema, type OrderActor, type OrderSnapshot } from '@cassidys/contracts';
import { localDateTime, type Clock, type IdGen } from '@cassidys/domain';
import type { Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import type { OrderWrite } from '../orders/store';
import { OutboxQueue } from '../outbox/queue';
import { ADVANCE_MOVED_REASON, routeProduction } from './routing';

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
        .select('id')
        .where('order_id', '=', orderId)
        .where('purpose', '=', 'SCHEDULED_PAPER')
        .executeTakeFirst();
      const now = this.clock.now();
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

/**
 * Owner request 2026-11-09: queue the wall ticket for an order taken for a later day (and
 * its corrections). Cheap filter here; the release decides on the locked latest revision.
 */
export async function enqueueAdvanceNotice(
  trx: Transaction<Database>,
  snapshot: OrderSnapshot,
  now: Date,
  ids: IdGen,
): Promise<void> {
  if (snapshot.fulfillmentStatus === 'DRAFT') return;
  if (!snapshot.fulfillment.scheduledAt) {
    // No longer scheduled: only an order with a wall copy up needs a step (to take it down).
    const wall = await trx
      .selectFrom('production_tickets')
      .select('id')
      .where('order_id', '=', snapshot.id)
      .where('purpose', '=', 'ADVANCE_NOTICE')
      .limit(1)
      .executeTakeFirst();
    if (!wall) return;
  }
  await OutboxQueue.enqueue(trx, {
    id: ids.next(),
    locationId: snapshot.locationId,
    topic: `schedule.${snapshot.locationId}`,
    eventType: 'order.advance_due',
    payload: { orderId: snapshot.id },
    availableAt: now,
  });
}

/**
 * Print, correct or take down the wall ticket, on the order's latest locked revision. The
 * order is "ahead" while it is accepted and scheduled for a shop-calendar day after today.
 * - Ahead: the first wall ticket prints (even if the order had a day-of ticket for an earlier
 *   day: it was moved to a later one); a change to its food, time or note prints the whole
 *   order again; price-only changes print nothing.
 * - No longer ahead before its day (moved to now or to today, started early, cancelled):
 *   a ticket says to take the wall copy down, once.
 * - On its day: nothing more (the day-of ticket replaces the wall copy).
 */
export async function releaseAdvanceNotice(
  db: Db,
  clock: Clock,
  ids: IdGen,
  locationId: string,
  orderId: string,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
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
    const now = clock.now();
    const location = await trx
      .selectFrom('locations')
      .select('timezone')
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const today = localDateTime(now, location.timezone).date;
    const dayOf = (iso: string | undefined) =>
      iso === undefined ? undefined : localDateTime(new Date(iso), location.timezone).date;
    const orderDay = dayOf(snapshot.fulfillment.scheduledAt);
    const ahead =
      snapshot.fulfillmentStatus === 'ACCEPTED' && orderDay !== undefined && orderDay > today;
    // The wall copy as it stands: the latest wall ticket and the day it promised.
    const wall = await trx
      .selectFrom('production_tickets')
      .select(['kind', 'order_revision'])
      .where('order_id', '=', orderId)
      .where('purpose', '=', 'ADVANCE_NOTICE')
      .orderBy('order_revision', 'desc')
      .executeTakeFirst();
    let wallDay: string | undefined;
    if (wall !== undefined && wall.kind !== 'CANCELLED') {
      const printed = await trx
        .selectFrom('order_revisions')
        .select('snapshot')
        .where('order_id', '=', orderId)
        .where('revision', '=', wall.order_revision)
        .executeTakeFirstOrThrow();
      wallDay = dayOf(OrderSnapshotSchema.parse(printed.snapshot).fulfillment.scheduledAt);
    }
    const route = (events: OrderWrite['events']) =>
      routeProduction(
        trx,
        {
          snapshot,
          events,
          actor: { deviceId: 'hub-scheduler', employeeId: null },
          occurredAt: now,
        },
        now,
        ids,
        'ADVANCE_NOTICE',
      );
    if (!ahead) {
      // A wall copy promising a day that has not come yet is now wrong: take it down.
      if (wallDay !== undefined && wallDay > today)
        await route([
          {
            type: 'OrderCancelled',
            reason:
              snapshot.fulfillmentStatus === 'CANCELLED'
                ? 'Advance order cancelled'
                : ADVANCE_MOVED_REASON,
          },
        ]);
      return;
    }
    await route([]);
  });
}
