import {
  PrinterHealthSchema,
  PRINTER_HEALTH_LABELS,
  type PrintingHealth,
  type PrinterHealthState,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { OutboxQueue } from '../outbox/queue';
import { driversStationIds } from './driver-slip';
import { isDriversStation } from './shop-stations';
export type { PrinterHealthState } from '@cassidys/contracts';

export const PRINTER_HEALTH_STALE_MS = 60_000;
/** An order for now still only accepted after this long lost its kitchen send (R-10). */
export const UNSENT_ORDER_ALERT_MS = 3 * 60_000;
/** ...and is still alerted on for this long, within a shift, not forever. */
export const UNSENT_ORDER_WINDOW_MS = 12 * 60 * 60_000;
const faults = new Set(['PAPER_OUT', 'COVER_OPEN', 'OFFLINE', 'PAUSED', 'ERROR']);

export class PrinterHealthStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}
  async record(
    locationId: string,
    printerId: string,
    state: PrinterHealthState,
    checkedAt: Date,
  ): Promise<void> {
    const health = PrinterHealthSchema.parse(state);
    if (
      !Number.isFinite(checkedAt.getTime()) ||
      checkedAt.getTime() > this.clock.now().getTime() + 5000
    )
      throw new Error('Invalid printer observation time');
    await this.db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('printers')
        .select('id')
        .where('id', '=', printerId)
        .where('location_id', '=', locationId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const previous = await trx
        .selectFrom('printer_health')
        .selectAll()
        .where('printer_id', '=', printerId)
        .executeTakeFirst();
      if (previous && previous.checked_at >= checkedAt) return;
      await trx
        .insertInto('printer_health')
        .values({ printer_id: printerId, location_id: locationId, health, checked_at: checkedAt })
        .onConflict((oc) => oc.column('printer_id').doUpdateSet({ health, checked_at: checkedAt }))
        .execute();
      if (previous?.health !== health)
        await OutboxQueue.enqueue(trx, {
          id: this.ids.next(),
          locationId,
          topic: `printers.${locationId}`,
          eventType: 'printer.health',
          payload: { printerId, health, checkedAt: checkedAt.toISOString() },
          availableAt: this.clock.now(),
        });
    });
  }
  async printers(locationId: string): Promise<PrintingHealth['printers']> {
    const rows = await this.db
      .selectFrom('printers as p')
      .leftJoin('printer_health as h', 'h.printer_id', 'p.id')
      .select([
        'p.id',
        'p.name',
        'p.profile',
        'p.transport',
        'p.enabled',
        'h.health',
        'h.checked_at',
      ])
      .where('p.location_id', '=', locationId)
      .orderBy('p.name')
      .execute();
    const now = this.clock.now().getTime();
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      profile: row.profile,
      transport: row.transport,
      enabled: row.enabled,
      checkedAt: row.checked_at?.toISOString() ?? null,
      health:
        !row.health || !row.checked_at
          ? 'UNOBSERVED'
          : now - row.checked_at.getTime() > PRINTER_HEALTH_STALE_MS ||
              row.checked_at.getTime() > now + 5000
            ? 'STALE'
            : row.health,
    }));
  }
  async summary(
    locationId: string,
    options: {
      /** A live hub refuses to send food with no station on (R-01): say so before it bites. */
      requireKitchenStation?: boolean;
      /** Minutes before a scheduled time that it goes to the kitchen (SCHEDULE_PREP_LEAD_MINUTES). */
      scheduleLeadMinutes?: number;
    } = {},
  ): Promise<PrintingHealth> {
    const printers = await this.printers(locationId),
      enabled = printers.filter((p) => p.enabled);
    // R-17: problems that keep orders from the kitchen come first, whatever the printers say.
    const kitchen = await this.kitchenProblem(locationId, options);
    if (kitchen !== undefined)
      return {
        state: 'down',
        message: kitchen.message,
        queued: 0,
        attention: kitchen.count,
        printers,
        serverTime: this.clock.nowIso(),
      };
    const jobs = await this.db
      .selectFrom('print_jobs')
      .select(['status', 'attempts', 'printer_id'])
      .where('location_id', '=', locationId)
      .where('status', 'in', ['QUEUED', 'SENDING', 'FAILED', 'UNKNOWN'])
      // A job a manager has checked (printed, not needed, reprinted) no longer needs anyone.
      .where('checked_at', 'is', null)
      .execute();
    const failed = jobs.filter((j) => j.status === 'FAILED').length,
      uncertain = jobs.filter((j) => j.status === 'UNKNOWN').length;
    const enabledIds = new Set(enabled.map((p) => p.id));
    const blocked = jobs.filter(
      (j) => j.status === 'QUEUED' && !enabledIds.has(j.printer_id),
    ).length;
    const retrying = jobs.filter(
      (j) => j.status === 'QUEUED' && j.attempts >= 2 && enabledIds.has(j.printer_id),
    ).length;
    const queued = jobs.filter((j) => j.status === 'QUEUED' || j.status === 'SENDING').length;
    const bad = enabled.find((p) => faults.has(p.health)),
      low = enabled.find((p) => p.health === 'PAPER_LOW'),
      unknown = enabled.find((p) =>
        ['UNOBSERVED', 'STALE', 'UNKNOWN', 'QUEUE_READY'].includes(p.health),
      );
    let state: PrintingHealth['state'] = 'ok',
      message = 'Printers ready';
    if (bad) {
      state = 'down';
      message = `${bad.name}: ${PRINTER_HEALTH_LABELS[bad.health]}`;
    } else if (failed || uncertain) {
      state = 'down';
      message = `${failed} failed, ${uncertain} uncertain print jobs; ask a manager to check paper before retrying`;
    } else if (blocked) {
      state = 'down';
      message = `${blocked} print jobs waiting on disabled printers; ask a manager to check routing`;
    } else if (low || retrying) {
      state = 'degraded';
      message = low
        ? `${low.name}: Paper low`
        : `${retrying} print jobs retrying; check printer and paper`;
    } else if (!enabled.length || unknown) {
      state = 'unknown';
      message = unknown
        ? `${unknown.name}: ${PRINTER_HEALTH_LABELS[unknown.health]}`
        : 'No enabled printers';
    }
    // An order that never reached the kitchen is as urgent as a printer fault, and neither
    // hides the other (R-10).
    const unsent = await this.unsentOrders(locationId);
    if (unsent > 0) {
      const lost = `${String(unsent)} order${unsent === 1 ? ' was' : 's were'} accepted but not sent to the kitchen: check the order board and send ${unsent === 1 ? 'it' : 'them'}`;
      message = state === 'down' ? `${lost}. Also: ${message}` : lost;
      state = 'down';
    }
    // A delivery sent without its driver's slip (the Drivers station is off): the order went
    // through; the driver needs the address from the order screen until the station is on.
    const noSlip = await this.deliveriesWithoutSlip(locationId);
    if (noSlip > 0) {
      const missing = `${String(noSlip)} deliver${noSlip === 1 ? 'y has' : 'ies have'} no driver's receipt: the Drivers printer station is off. Give the driver the address from the order screen; a manager turns the station on`;
      message = state === 'down' ? `${missing}. Also: ${message}` : missing;
      state = 'down';
    }
    return {
      state,
      message,
      queued,
      attention: failed + uncertain + retrying + blocked + unsent + noSlip,
      printers,
      serverTime: this.clock.nowIso(),
    };
  }

  /**
   * R-17: no kitchen station turned on (on a live hub), or scheduled orders past the time
   * they should have gone to the kitchen and still not sent (their timed send failed or is
   * stuck). Five minutes of slack so a send in progress is not an alarm.
   */
  private async kitchenProblem(
    locationId: string,
    options: { requireKitchenStation?: boolean; scheduleLeadMinutes?: number },
  ): Promise<{ message: string; count: number } | undefined> {
    if (options.requireKitchenStation === true) {
      const on = await this.db
        .selectFrom('kitchen_stations')
        .select(['id', 'name'])
        .where('location_id', '=', locationId)
        .where('enabled', '=', true)
        .execute();
      // The drivers station prints slips, not food: it does not count as a kitchen.
      if (!on.some((station) => !isDriversStation(station)))
        return {
          message:
            'No kitchen station is turned on: orders cannot be sent to the kitchen. Ask a manager to turn one on in Printing settings',
          count: 1,
        };
    }
    const lead = options.scheduleLeadMinutes ?? 15;
    const due = new Date(this.clock.now().getTime() + (lead - 5) * 60_000);
    const late = await this.db
      .selectFrom('orders')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('location_id', '=', locationId)
      .where('fulfillment_status', '=', 'ACCEPTED')
      .where('scheduled_at', 'is not', null)
      .where('scheduled_at', '<', due)
      .executeTakeFirstOrThrow();
    const n = Number(late.n);
    if (n === 0) return undefined;
    return {
      message: `${String(n)} scheduled order${n === 1 ? ' is' : 's are'} past ${n === 1 ? 'its' : 'their'} kitchen time and not sent: check the order board and send ${n === 1 ? 'it' : 'them'}`,
      count: n,
    };
  }

  /**
   * R-10: an order for now is sent straight after it is accepted. One still only accepted
   * minutes later lost its send (the terminal died between its two calls, or the kitchen
   * refused it) and nothing will retry it. Orders older than the window are left to the
   * end-of-day review, so one abandoned order cannot hold the alert on for good.
   */
  /**
   * Deliveries in the kitchen (sent, not yet out) that have no driver's slip, at a shop that
   * has a Drivers station (none set up: nothing to say). Same window as unsent orders.
   */
  private async deliveriesWithoutSlip(locationId: string): Promise<number> {
    const stations = await driversStationIds(this.db, locationId);
    if (stations.length === 0) return 0;
    const now = this.clock.now().getTime();
    const row = await this.db
      .selectFrom('orders as o')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('o.location_id', '=', locationId)
      .where('o.fulfillment_type', '=', 'DELIVERY')
      .where('o.fulfillment_status', 'in', ['IN_PRODUCTION', 'READY'])
      .where('o.updated_at', '>', new Date(now - UNSENT_ORDER_WINDOW_MS))
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('production_tickets as t')
              .select('t.id')
              .whereRef('t.order_id', '=', 'o.id')
              .where('t.station_id', 'in', stations),
          ),
        ),
      )
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  private async unsentOrders(locationId: string): Promise<number> {
    const now = this.clock.now().getTime();
    const row = await this.db
      .selectFrom('orders')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('location_id', '=', locationId)
      .where('fulfillment_status', '=', 'ACCEPTED')
      .where('scheduled_at', 'is', null)
      .where('updated_at', '<', new Date(now - UNSENT_ORDER_ALERT_MS))
      .where('updated_at', '>', new Date(now - UNSENT_ORDER_WINDOW_MS))
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }
}
