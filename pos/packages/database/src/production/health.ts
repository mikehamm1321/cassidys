import {
  PrinterHealthSchema,
  PRINTER_HEALTH_LABELS,
  type PrintingHealth,
  type PrinterHealthState,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { OutboxQueue } from '../outbox/queue';
export type { PrinterHealthState } from '@cassidys/contracts';

export const PRINTER_HEALTH_STALE_MS = 60_000;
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
  async summary(locationId: string): Promise<PrintingHealth> {
    const printers = await this.printers(locationId),
      enabled = printers.filter((p) => p.enabled);
    const jobs = await this.db
      .selectFrom('print_jobs')
      .select(['status', 'attempts', 'printer_id'])
      .where('location_id', '=', locationId)
      .where('status', 'in', ['QUEUED', 'SENDING', 'FAILED', 'UNKNOWN'])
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
    return {
      state,
      message,
      queued,
      attention: failed + uncertain + retrying + blocked,
      printers,
      serverTime: this.clock.nowIso(),
    };
  }
}
