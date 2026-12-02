import type { PayRate, PayRateAdd } from '@cassidys/contracts';
import type { IdGen } from '@cassidys/domain';
import type { Db } from '../db';

export class PayRateError extends Error {
  constructor(readonly code: 'EMPLOYEE_NOT_FOUND') {
    super('No such employee at this location');
    this.name = 'PayRateError';
  }
}

/**
 * M9-T09: hourly pay rates as history (one row per entry, never edited). The newest entry
 * for a date wins, so a typo is fixed by entering the right rate for the same date.
 */
export class PayRateStore {
  constructor(
    private readonly db: Db,
    private readonly ids: IdGen,
  ) {}

  async add(
    locationId: string,
    employeeId: string,
    add: PayRateAdd,
    setBy: string,
    now: Date,
  ): Promise<PayRate> {
    const employee = await this.db
      .selectFrom('employees')
      .select('id')
      .where('id', '=', employeeId)
      .where('location_id', '=', locationId)
      .executeTakeFirst();
    if (employee === undefined) throw new PayRateError('EMPLOYEE_NOT_FOUND');
    const id = this.ids.next();
    await this.db
      .insertInto('employee_pay_rates')
      .values({
        id,
        location_id: locationId,
        employee_id: employeeId,
        hourly_cents: add.hourlyCents,
        effective_from: add.effectiveFrom,
        set_by: setBy,
        reason: add.reason,
        created_at: now,
      })
      .execute();
    const saved = (await this.history(locationId)).find((r) => r.id === id);
    if (saved === undefined) throw new Error('Pay rate not saved');
    return saved;
  }

  /** Every entry at the location, newest first, with who set it. */
  async history(locationId: string): Promise<PayRate[]> {
    const rows = await this.db
      .selectFrom('employee_pay_rates as r')
      .innerJoin('employees as e', 'e.id', 'r.set_by')
      .select([
        'r.id',
        'r.employee_id',
        'r.hourly_cents',
        'r.effective_from',
        'r.reason',
        'r.created_at',
        'e.display_name as set_by_name',
      ])
      .where('r.location_id', '=', locationId)
      .orderBy('r.effective_from', 'desc')
      .orderBy('r.created_at', 'desc')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      employeeId: r.employee_id,
      hourlyCents: r.hourly_cents,
      effectiveFrom: r.effective_from,
      reason: r.reason,
      setBy: r.set_by_name,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }
}
