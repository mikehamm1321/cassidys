import { createHash } from 'node:crypto';
import {
  CashCommandSchema,
  CashMovementSchema,
  CashSavedSchema,
  CashDrawersSchema,
  DriverCashSchema,
  type CashCommand,
  type CashMovement,
  type CashSaved,
  type LedgerPost,
} from '@cassidys/contracts';
import { cents, subtract, ZERO, type Clock, type IdGen } from '@cassidys/domain';
import { projectDriverSettlement, type DriverSettlementEntry } from '@cassidys/payments';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { LedgerStore } from './ledger';
import { OutboxQueue } from '../outbox/queue';

export class CashError extends Error {
  constructor(
    readonly kind:
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'KEY_REUSED'
      | 'CONFLICT'
      | 'CLOSED'
      | 'SETTLED'
      | 'DRAWER_UNAVAILABLE'
      | 'INSUFFICIENT_CASH'
      | 'DRIVER_UNAVAILABLE',
  ) {
    super(
      {
        FORBIDDEN: 'A manager must confirm this cash movement',
        NOT_FOUND: 'Cash record not found',
        KEY_REUSED: 'Cash request key already used with different content',
        CONFLICT: 'Cash records changed; refresh before confirming',
        CLOSED: 'Driver shift is closed',
        SETTLED: 'Driver cash has already been settled',
        DRAWER_UNAVAILABLE: 'Choose an active drawer at this location',
        INSUFFICIENT_CASH: 'The drawer has insufficient recorded cash',
        DRIVER_UNAVAILABLE: 'This driver is not available for a bank issue',
      }[kind],
    );
  }
}
interface Context {
  actor: { employeeId: string; deviceId: string };
  key: string;
  canManage: boolean;
}
export class CashStore {
  private readonly ledger: LedgerStore;
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {
    this.ledger = new LedgerStore(db, clock, ids);
  }
  private async entries(
    trx: Transaction<Database>,
    locationId: string,
    shiftId: string,
  ): Promise<DriverSettlementEntry[]> {
    const rows = await trx
      .selectFrom('driver_cash_movements as m')
      .innerJoin('money_commands as c', 'c.id', 'm.command_id')
      .select([
        'm.id',
        'm.driver_id',
        'm.payload',
        'm.recorded_at',
        'c.command_key',
        'c.actor_id',
        'c.device_id',
      ])
      .where('m.location_id', '=', locationId)
      .where('m.shift_id', '=', shiftId)
      .orderBy('m.sequence')
      .execute();
    return rows.map((row) => ({
      id: row.id,
      locationId,
      shiftId,
      driverId: row.driver_id,
      key: row.command_key,
      actorId: row.actor_id,
      deviceId: row.device_id,
      recordedAt: row.recorded_at.toISOString(),
      movement: CashMovementSchema.parse(row.payload),
    }));
  }
  get(locationId: string, shiftId: string, ownEmployeeId?: string) {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        let query = trx
          .selectFrom('driver_shifts')
          .select(['employee_id', 'status'])
          .where('location_id', '=', locationId)
          .where('id', '=', shiftId);
        if (ownEmployeeId) query = query.where('employee_id', '=', ownEmployeeId);
        const shift = await query.executeTakeFirst();
        if (!shift) return undefined;
        const state = await trx
          .selectFrom('driver_cash_states')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('shift_id', '=', shiftId)
          .executeTakeFirst();
        return DriverCashSchema.parse({
          shiftId,
          driverId: shift.employee_id,
          version: state?.version ?? 0,
          status: state?.settled_at ? 'SETTLED' : state ? 'OPEN' : 'UNSTARTED',
          shiftStatus: shift.status,
          projection: projectDriverSettlement(
            { locationId, shiftId, driverId: shift.employee_id },
            await this.entries(trx, locationId, shiftId),
          ),
        });
      });
  }
  async drawers(locationId: string) {
    const rows = await this.db
      .selectFrom('cash_drawers as d')
      .leftJoin('money_accounts as a', 'a.drawer_id', 'd.id')
      .leftJoin('journal_postings as p', 'p.account_id', 'a.id')
      .select([
        'd.id',
        'd.name',
        'd.active',
        sql<string>`COALESCE(sum(p.delta_cents),0)::text`.as('balance'),
      ])
      .where('d.location_id', '=', locationId)
      .groupBy(['d.id', 'd.name', 'd.active'])
      .orderBy('d.name')
      .orderBy('d.id')
      .execute();
    return CashDrawersSchema.parse(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        active: r.active,
        balanceCents: cents(Number(r.balance)),
      })),
    );
  }
  async execute(locationId: string, raw: CashCommand, context: Context): Promise<CashSaved> {
    const command = CashCommandSchema.parse(raw);
    if (command.type !== 'DECLARE_CASH_TIPS' && !context.canManage)
      throw new CashError('FORBIDDEN');
    const hash = createHash('sha256')
      .update(
        JSON.stringify({
          command,
          actor: { employeeId: context.actor.employeeId, deviceId: context.actor.deviceId },
        }),
      )
      .digest('hex');
    return this.db.transaction().execute(async (trx) => {
      const location = await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forUpdate()
        .executeTakeFirst();
      if (!location) throw new CashError('NOT_FOUND');
      const shiftId = 'shiftId' in command ? command.shiftId : null;
      const shift = shiftId
        ? await trx
            .selectFrom('driver_shifts')
            .selectAll()
            .where('location_id', '=', locationId)
            .where('id', '=', shiftId)
            .forUpdate()
            .executeTakeFirst()
        : undefined;
      if (shiftId && !shift) throw new CashError('NOT_FOUND');
      if (shift && !context.canManage && shift.employee_id !== context.actor.employeeId)
        throw new CashError('FORBIDDEN');
      const prior = await trx
        .selectFrom('money_commands')
        .select(['command_hash', 'result'])
        .where('location_id', '=', locationId)
        .where('command_key', '=', context.key)
        .executeTakeFirst();
      if (prior) {
        if (prior.command_hash !== hash) throw new CashError('KEY_REUSED');
        return CashSavedSchema.parse(prior.result);
      }
      const commandId = this.ids.next(),
        now = this.clock.now();
      let result: CashSaved,
        journalId: string | null = null,
        movement: CashMovement | undefined;
      if (command.type === 'CREATE_DRAWER') {
        const exists = await trx
          .selectFrom('cash_drawers')
          .select('id')
          .where('location_id', '=', locationId)
          .where((eb) => eb.or([eb('id', '=', command.drawerId), eb('name', '=', command.name)]))
          .executeTakeFirst();
        if (exists) throw new CashError('CONFLICT');
        await trx
          .insertInto('cash_drawers')
          .values({
            id: command.drawerId,
            location_id: locationId,
            name: command.name,
            active: true,
          })
          .execute();
        if (command.openingCents > 0)
          await this.ledger.postInTransaction(
            trx,
            locationId,
            {
              sourceType: 'DRAWER_OPEN',
              sourceId: command.drawerId,
              reason: 'Confirmed initial drawer cash',
              postings: [
                {
                  account: { kind: 'DRAWER_CASH', drawerId: command.drawerId },
                  deltaCents: command.openingCents,
                },
                {
                  account: { kind: 'OPENING_EQUITY' },
                  deltaCents: subtract(ZERO, cents(command.openingCents)),
                },
              ],
            },
            { actor: context.actor, key: `cash:${commandId}` },
          );
        result = { commandId, drawerId: command.drawerId };
      } else {
        if (!shift) throw new CashError('NOT_FOUND');
        if (shift.status !== 'OPEN') throw new CashError('CLOSED');
        const state = await trx
          .selectFrom('driver_cash_states')
          .selectAll()
          .where('shift_id', '=', shift.id)
          .executeTakeFirst();
        if (state?.settled_at) throw new CashError('SETTLED');
        if ((state?.version ?? 0) !== command.expectedVersion) throw new CashError('CONFLICT');
        if (command.type === 'DECLARE_CASH_TIPS') {
          if (command.amountCents > 0)
            movement = { type: 'CASH_TIPS_DECLARED', amountCents: command.amountCents };
        } else {
          const drawer = await trx
            .selectFrom('cash_drawers')
            .select('id')
            .where('location_id', '=', locationId)
            .where('id', '=', command.drawerId)
            .where('active', '=', true)
            .executeTakeFirst();
          if (!drawer) throw new CashError('DRAWER_UNAVAILABLE');
          if (command.type === 'ISSUE_BANK') {
            const employee = await trx
              .selectFrom('employees')
              .select(['active', 'role_id'])
              .where('location_id', '=', locationId)
              .where('id', '=', shift.employee_id)
              .executeTakeFirst();
            if (!employee?.active || employee.role_id !== 'DRIVER')
              throw new CashError('DRIVER_UNAVAILABLE');
            const balance = await trx
              .selectFrom('money_accounts as a')
              .leftJoin('journal_postings as p', 'p.account_id', 'a.id')
              .select(sql<string>`COALESCE(sum(p.delta_cents),0)::text`.as('balance'))
              .where('a.location_id', '=', locationId)
              .where('a.drawer_id', '=', command.drawerId)
              .executeTakeFirstOrThrow();
            if (cents(Number(balance.balance)) < command.amountCents)
              throw new CashError('INSUFFICIENT_CASH');
          }
          movement = {
            type: command.type === 'ISSUE_BANK' ? 'BANK_ISSUED' : 'CASH_HANDED_IN',
            drawerId: command.drawerId,
            amountCents: command.amountCents,
          };
          const amount = cents(command.amountCents),
            driverDelta = command.type === 'ISSUE_BANK' ? amount : subtract(ZERO, amount);
          const input: LedgerPost = {
            sourceType: command.type === 'ISSUE_BANK' ? 'BANK_ISSUED' : 'CASH_HANDED_IN',
            sourceId: commandId,
            reason: command.reason,
            postings: [
              { account: { kind: 'DRIVER_CASH', shiftId: shift.id }, deltaCents: driverDelta },
              {
                account: { kind: 'DRAWER_CASH', drawerId: command.drawerId },
                deltaCents: subtract(ZERO, driverDelta),
              },
            ],
          };
          journalId = (
            await this.ledger.postInTransaction(trx, locationId, input, {
              actor: context.actor,
              key: `cash:${commandId}`,
            })
          ).transactionId;
        }
        if (!state)
          await trx
            .insertInto('driver_cash_states')
            .values({ shift_id: shift.id, location_id: locationId, version: 0, settled_at: null })
            .execute();
        result = { commandId, shiftId: shift.id, version: command.expectedVersion + 1 };
        await trx
          .updateTable('driver_cash_states')
          .set({ version: command.expectedVersion + 1 })
          .where('shift_id', '=', shift.id)
          .execute();
      }
      await trx
        .insertInto('money_commands')
        .values({
          id: commandId,
          location_id: locationId,
          shift_id: shiftId,
          command_key: context.key,
          command_hash: hash,
          type: command.type,
          request: JSON.stringify(command),
          result: JSON.stringify(result),
          actor_id: context.actor.employeeId,
          device_id: context.actor.deviceId,
          recorded_at: now,
        })
        .execute();
      if (movement && shift) {
        await trx
          .insertInto('driver_cash_movements')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            shift_id: shift.id,
            driver_id: shift.employee_id,
            command_id: commandId,
            payload: JSON.stringify(movement),
            journal_id: journalId,
            drawer_id: 'drawerId' in movement ? movement.drawerId : null,
            recorded_at: now,
          })
          .execute();
        // Validate aggregate cents/references while every write can still roll back.
        projectDriverSettlement(
          { locationId, shiftId: shift.id, driverId: shift.employee_id },
          await this.entries(trx, locationId, shift.id),
        );
      }
      await OutboxQueue.enqueue(trx, {
        id: this.ids.next(),
        locationId,
        topic: `money.${locationId}`,
        eventType: 'cash.changed',
        payload: result,
        availableAt: now,
      });
      return result;
    });
  }
}
