import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { sql, type Db } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * M8-T02b: staff see whether the shop is taking orders from its website, and pause or
 * resume them from a terminal (a rush, an oven down). The switch is kept with the location,
 * so it survives a hub restart; the hub tells the ordering service on its next heartbeat
 * (within seconds), and the website then says to call. Every change is on the audit log.
 */
export const onlineOrderingRoutes: FastifyPluginCallback = (app, _options, done) => {
  const db = () => {
    if (!app.db) throw ApiError.unavailable('Online ordering needs the hub database');
    return app.db;
  };
  const state = async () => {
    const paused = await onlineOrderingPaused(db(), app.locationId);
    return {
      /** Delivery orders are taken from the website (off until a manager switches it on). */
      delivery: await onlineDeliveryOn(db(), app.locationId),
      /** The hub is set up to take online orders at all. */
      configured: app.onlineIntake !== undefined,
      paused,
      /** When the ordering service last answered the hub; null: not yet since it started. */
      lastReachedAt: app.onlineIntake?.lastReachedAt?.toISOString() ?? null,
    };
  };

  app.get('/online-ordering', { config: { auth: {} } }, () => state());

  // Anyone who takes orders can stop the website sending more; resuming is the same right.
  app.put(
    '/online-ordering',
    { config: { auth: { permission: 'ORDER_EDIT' } } },
    async (request) => {
      const body = parseWith(
        z
          .object({ paused: z.boolean().optional(), delivery: z.boolean().optional() })
          .strict()
          .refine((b) => (b.paused === undefined) !== (b.delivery === undefined), {
            message: 'Send either paused or delivery',
          }),
        request.body,
        'body',
      );
      const staff = requireStaff(request);
      // Whether drivers take website orders is a manager's call, like running deliveries.
      if (body.delivery !== undefined && !staff.permissions.includes('DELIVERY_RUN_MANAGE'))
        throw ApiError.forbidden('Only a manager can switch online delivery on or off');
      const key = body.delivery !== undefined ? 'onlineDelivery' : 'onlineOrderingPaused';
      const value = body.delivery ?? body.paused ?? false;
      const action =
        body.delivery !== undefined
          ? value
            ? 'ONLINE_DELIVERY_ON'
            : 'ONLINE_DELIVERY_OFF'
          : value
            ? 'ONLINE_ORDERING_PAUSED'
            : 'ONLINE_ORDERING_RESUMED';
      const database = db();
      await database.transaction().execute(async (trx) => {
        const row = await trx
          .selectFrom('locations')
          .select('settings')
          .where('id', '=', app.locationId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
        if ((row.settings[key] === true) === value) return;
        await trx
          .updateTable('locations')
          .set({
            settings: sql`settings || ${JSON.stringify({ [key]: value })}::jsonb`,
            updated_at: app.clock.now(),
          })
          .where('id', '=', app.locationId)
          .execute();
        await trx
          .insertInto('audit_logs')
          .values({
            id: app.idGen.next(),
            location_id: app.locationId,
            occurred_at: app.clock.now(),
            actor_employee_id: staff.employee.id,
            device_id: staff.deviceId,
            action,
            target_type: 'location',
            target_id: app.locationId,
            reason: null,
            details: JSON.stringify({}),
            request_id: request.id,
          })
          .execute();
      });
      return state();
    },
  );
  done();
};

/** The shop's own switch (not the hub's configuration): true while staff paused the website. */
export async function onlineOrderingPaused(db: Db, locationId: string): Promise<boolean> {
  const row = await db
    .selectFrom('locations')
    .select('settings')
    .where('id', '=', locationId)
    .executeTakeFirst();
  return row?.settings['onlineOrderingPaused'] === true;
}

/** Whether the shop takes delivery orders from its website: off until a manager says so. */
export async function onlineDeliveryOn(db: Db, locationId: string): Promise<boolean> {
  const row = await db
    .selectFrom('locations')
    .select('settings')
    .where('id', '=', locationId)
    .executeTakeFirst();
  return row?.settings['onlineDelivery'] === true;
}
