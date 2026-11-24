import type { PaymentReminderRemoved } from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';

/**
 * Q-93: a terminal's "payment taken, not recorded" reminder (R-76) was removed by a person.
 * The hub only writes it down, so a removed reminder can be traced: it records no payment,
 * changes no order and needs no order to exist (the hub may have refused it, or never got it).
 */
export class PaymentReminderStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async removed(
    locationId: string,
    report: PaymentReminderRemoved,
    /** Who is signed in as the hub is told: the same person, unless the hub was away then. */
    actor: { deviceId: string; employeeId: string },
  ): Promise<void> {
    const order = await this.db
      .selectFrom('orders')
      .select('id')
      .where('location_id', '=', locationId)
      .where('id', '=', report.orderId)
      .executeTakeFirst();
    const { orderId, ...said } = report;
    await this.db
      .insertInto('audit_logs')
      .values({
        id: this.ids.next(),
        location_id: locationId,
        occurred_at: this.clock.now(),
        actor_employee_id: actor.employeeId,
        device_id: actor.deviceId,
        action: 'PAYMENT_REMINDER_REMOVED',
        target_type: 'order',
        target_id: orderId,
        reason: null,
        details: JSON.stringify({
          ...said,
          orderKnown: order !== undefined,
          toldBySomeoneElse:
            report.removedByEmployeeId !== null && report.removedByEmployeeId !== actor.employeeId,
        }),
        request_id: null,
      })
      .execute();
  }
}
