import { createHash } from 'node:crypto';
import {
  CashCommandSchema,
  CashMovementSchema,
  CashSavedSchema,
  CashDrawersSchema,
  DriverCashSchema,
  DriverCashViewSchema,
  type CashCommand,
  type CashMovement,
  type CashSaved,
  type LedgerPost,
  OrderSnapshotSchema,
  type OrderEventBody,
} from '@cassidys/contracts';
import {
  add,
  applyOrderEvent,
  cents,
  subtract,
  ZERO,
  type Clock,
  type IdGen,
} from '@cassidys/domain';
import { projectDriverSettlement, type DriverSettlementEntry } from '@cassidys/payments';
import { reservedBase } from './payment-attempts';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { LedgerStore } from './ledger';
import { OutboxQueue } from '../outbox/queue';
import { OrderStore } from '../orders/store';
import { settleDriverCash } from './settlement';
import { payDriverCardTips } from './tip-payout';

import { CashError } from './cash-errors';
export { CashError } from './cash-errors';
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
      .execute((trx) => this.readCash(trx, locationId, shiftId, ownEmployeeId));
  }
  private async readCash(
    trx: Transaction<Database>,
    locationId: string,
    shiftId: string,
    ownEmployeeId?: string,
  ) {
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
      settlement:
        (
          await trx
            .selectFrom('driver_settlements')
            .select('summary')
            .where('location_id', '=', locationId)
            .where('shift_id', '=', shiftId)
            .executeTakeFirst()
        )?.summary ?? null,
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
  }
  /** One snapshot for the balance, source payments, current order revisions and run. */
  view(locationId: string, shiftId: string | null, ownEmployeeId?: string) {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        let selected = shiftId;
        if (!selected) {
          if (!ownEmployeeId) return undefined;
          selected =
            (
              await trx
                .selectFrom('driver_shifts')
                .select('id')
                .where('location_id', '=', locationId)
                .where('employee_id', '=', ownEmployeeId)
                .where('status', '=', 'OPEN')
                .executeTakeFirst()
            )?.id ?? null;
        }
        if (!selected) return undefined;
        const cash = await this.readCash(trx, locationId, selected, ownEmployeeId);
        if (!cash) return undefined;
        const activeRun = !!(await trx
          .selectFrom('delivery_runs')
          .select('id')
          .where('location_id', '=', locationId)
          .where('shift_id', '=', selected)
          .where('status', '=', 'DEPARTED')
          .executeTakeFirst());
        const rows = await trx
          .selectFrom('orders as o')
          .innerJoin('order_revisions as v', (j) =>
            j.onRef('v.order_id', '=', 'o.id').onRef('v.revision', '=', 'o.revision'),
          )
          .select([
            'v.snapshot',
            sql<string>`(SELECT COALESCE(sum(p.amount_cents),0)::text FROM payments p WHERE p.location_id=o.location_id AND p.order_id=o.id)`.as(
              'captured',
            ),
            sql<string>`(SELECT COALESCE(sum(p.amount_cents),0)::text FROM payments p WHERE p.location_id=o.location_id AND p.order_id=o.id AND p.tender_type='CARD_EXTERNAL')`.as(
              'credit',
            ),
          ])
          .where('o.location_id', '=', locationId)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom('delivery_run_stops as s')
                .innerJoin('delivery_runs as r', 'r.id', 's.run_id')
                .select('s.order_id')
                .whereRef('s.order_id', '=', 'o.id')
                .where('s.location_id', '=', locationId)
                .where('r.shift_id', '=', selected)
                .where('s.failed_at', 'is', null)
                .where('s.resolved_at', 'is', null)
                .where((q) =>
                  q.or([q('s.active', '=', true), q('s.delivered_at', 'is not', null)]),
                ),
            ),
          )
          .orderBy('o.created_at')
          .orderBy('o.id')
          .execute();
        const orders = rows.map((row) => {
          const order = OrderSnapshotSchema.parse(row.snapshot),
            capturedCents = cents(Number(row.captured));
          const totalCents = order.quote.ok ? order.quote.totalCents : null;
          const dueCents = totalCents === null ? null : subtract(cents(totalCents), capturedCents);
          return {
            orderId: order.id,
            displayNumber: order.displayNumber,
            revision: order.revision,
            creditCents: cents(Number(row.credit)),
            fulfillmentStatus: order.fulfillmentStatus,
            paymentStatus: order.paymentStatus,
            totalCents,
            capturedCents,
            dueCents,
            collectible:
              cash.shiftStatus === 'OPEN' &&
              cash.status !== 'SETTLED' &&
              dueCents !== null &&
              dueCents > 0 &&
              ['OUT_FOR_DELIVERY', 'DELIVERED'].includes(order.fulfillmentStatus) &&
              ['UNPAID', 'PARTIALLY_PAID'].includes(order.paymentStatus),
          };
        });
        const creditCents = orders.reduce((sum, o) => add(sum, o.creditCents), ZERO);
        // Q-89: what this driver gave back to customers out of the cash in hand.
        const returned = await trx
          .selectFrom('driver_cash_movements')
          .select(sql<string>`COALESCE(sum((payload->>'amountCents')::numeric),0)::text`.as('sum'))
          .where('location_id', '=', locationId)
          .where('shift_id', '=', selected)
          .where(sql<boolean>`payload->>'type' = 'CASH_RETURNED'`)
          .executeTakeFirstOrThrow();
        return DriverCashViewSchema.parse({
          cash,
          activeRun,
          creditCents,
          returnedCents: cents(Number(returned.sum)),
          orders,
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
    if (!['DECLARE_CASH_TIPS', 'CAPTURE_CASH'].includes(command.type) && !context.canManage)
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
      // Global lock order: affected orders, then location, then driver shift.
      if (command.type === 'CAPTURE_CASH') {
        const order = await trx
          .selectFrom('orders')
          .select('id')
          .where('location_id', '=', locationId)
          .where('id', '=', command.orderId)
          .forUpdate()
          .executeTakeFirst();
        if (!order) throw new CashError('NOT_FOUND');
      }
      const location = await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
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
        .select(['command_hash', 'request', 'actor_id', 'device_id', 'result'])
        .where('location_id', '=', locationId)
        .where('command_key', '=', context.key)
        .executeTakeFirst();
      if (prior) {
        if (prior.command_hash !== hash) {
          // Pre-canonicalization receipts retain UUID casing. Compare their parsed
          // intent and original actor without mutating immutable historical facts.
          const previous = CashCommandSchema.safeParse(prior.request);
          if (
            !previous.success ||
            prior.actor_id !== context.actor.employeeId ||
            prior.device_id !== context.actor.deviceId ||
            JSON.stringify(previous.data) !== JSON.stringify(command)
          )
            throw new CashError('KEY_REUSED');
        }
        return CashSavedSchema.parse(prior.result);
      }
      const commandId = this.ids.next(),
        now = this.clock.now();
      let result: CashSaved,
        journalId: string | null = null,
        movement: CashMovement | undefined;
      let captured: Partial<CashSaved> = {};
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
        if (command.type === 'SETTLE') {
          const settlement = await settleDriverCash(
            trx,
            this.ledger,
            locationId,
            command,
            commandId,
            shift.employee_id,
            context.actor,
            now,
            await this.entries(trx, locationId, shift.id),
          );
          movement = settlement.movement;
          journalId = settlement.journalId;
          captured = { settlementId: settlement.settlementId };
        } else if (command.type === 'PAY_CARD_TIPS') {
          const payout = await payDriverCardTips(
            trx,
            this.ledger,
            locationId,
            command,
            commandId,
            shift.employee_id,
            context.actor,
            await this.entries(trx, locationId, shift.id),
          );
          movement = payout.movement;
          journalId = payout.journalId;
        } else if (command.type === 'CAPTURE_CASH') {
          const capture = await this.capture(trx, locationId, command, context, commandId, now);
          movement = capture.movement;
          journalId = capture.journalId;
          captured = capture.saved;
        } else if (command.type === 'DECLARE_CASH_TIPS') {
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
          // Q-82: a $0 bank moves no money, so it has no journal (zero postings are refused);
          // the BANK_ISSUED fact and the version bump still record that a bank was given.
          if (command.type === 'ISSUE_BANK' && amount === ZERO) journalId = null;
          else {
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
        }
        if (!state)
          await trx
            .insertInto('driver_cash_states')
            .values({ shift_id: shift.id, location_id: locationId, version: 0, settled_at: null })
            .execute();
        result = {
          commandId,
          shiftId: shift.id,
          version: command.expectedVersion + 1,
          ...captured,
        };
        await trx
          .updateTable('driver_cash_states')
          .set({
            version: command.expectedVersion + 1,
            ...(command.type === 'SETTLE' ? { settled_at: now } : {}),
          })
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
            payment_id: movement.type === 'CASH_CAPTURED' ? movement.paymentId : null,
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
        payload: {
          commandId,
          ...(result.shiftId ? { shiftId: result.shiftId, version: result.version } : {}),
          ...(result.drawerId ? { drawerId: result.drawerId } : {}),
        },
        availableAt: now,
      });
      return result;
    });
  }
  private async capture(
    trx: Transaction<Database>,
    locationId: string,
    command: Extract<CashCommand, { type: 'CAPTURE_CASH' }>,
    context: Context,
    commandId: string,
    now: Date,
  ) {
    const row = await trx
      .selectFrom('orders as o')
      .innerJoin('order_revisions as r', (join) =>
        join.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
      )
      .select('r.snapshot')
      .where('o.location_id', '=', locationId)
      .where('o.id', '=', command.orderId)
      .executeTakeFirst();
    if (!row) throw new CashError('NOT_FOUND');
    const order = OrderSnapshotSchema.parse(row.snapshot);
    if (order.revision !== command.expectedRevision) throw new CashError('CONFLICT');
    const stop = await trx
      .selectFrom('delivery_run_stops as s')
      .innerJoin('delivery_runs as r', 'r.id', 's.run_id')
      .select(['s.delivered_at', 'r.status'])
      .where('s.location_id', '=', locationId)
      .where('s.order_id', '=', order.id)
      .where('r.shift_id', '=', command.shiftId)
      .where('s.failed_at', 'is', null)
      .where('s.resolved_at', 'is', null)
      .where((eb) => eb.or([eb('s.active', '=', true), eb('s.delivered_at', 'is not', null)]))
      .executeTakeFirst();
    if (
      !stop ||
      !order.quote.ok ||
      !['OUT_FOR_DELIVERY', 'DELIVERED'].includes(order.fulfillmentStatus) ||
      !['UNPAID', 'PARTIALLY_PAID'].includes(order.paymentStatus)
    )
      throw new CashError('ORDER_UNAVAILABLE');
    const sum = await trx
      .selectFrom('payments')
      .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('captured'))
      .where('location_id', '=', locationId)
      .where('order_id', '=', order.id)
      .executeTakeFirstOrThrow();
    const previous = cents(Number(sum.captured)),
      total = cents(order.quote.totalCents),
      amount = cents(command.amountCents);
    const due = subtract(subtract(total, previous), await reservedBase(trx, order.id));
    if (amount > due) throw new CashError('AMOUNT_EXCEEDS_DUE');
    const paymentId = this.ids.next(),
      captured = add(previous, amount),
      remainingCents = subtract(total, captured),
      changeCents = subtract(cents(command.tenderedCents), amount);
    const journal = await this.ledger.postInTransaction(
      trx,
      locationId,
      {
        sourceType: 'CASH_CAPTURED',
        sourceId: paymentId,
        reason: 'Confirmed customer cash collected',
        postings: [
          { account: { kind: 'DRIVER_CASH', shiftId: command.shiftId }, deltaCents: amount },
          { account: { kind: 'ORDER_CLEARING' }, deltaCents: subtract(ZERO, amount) },
        ],
      },
      { actor: context.actor, key: `cash:${commandId}` },
    );
    const event: OrderEventBody = {
      type: 'OrderCashCaptured',
      paymentId,
      amountCents: amount,
      capturedCents: captured,
      totalCents: total,
    };
    const state = applyOrderEvent(
        {
          channel: order.channel,
          cart: order.cart,
          fulfillment: order.fulfillment,
          fulfillmentStatus: order.fulfillmentStatus,
          paymentStatus: order.paymentStatus,
        },
        event,
      ),
      orderRevision = order.revision + 1;
    await trx
      .insertInto('payments')
      .values({
        id: paymentId,
        location_id: locationId,
        order_id: order.id,
        shift_id: command.shiftId,
        command_id: commandId,
        journal_id: journal.transactionId,
        tender_type: 'CASH',
        state: 'CAPTURED',
        amount_cents: amount,
        tendered_cents: command.tenderedCents,
        change_cents: changeCents,
        order_revision: orderRevision,
        captured_at: now,
      })
      .execute();
    await new OrderStore(this.db, this.clock, this.ids).reviseInTransaction(
      trx,
      order.id,
      order.revision,
      {
        snapshot: {
          ...order,
          revision: orderRevision,
          paymentStatus: state.paymentStatus,
          updatedAt: now.toISOString(),
        },
        events: [event],
        actor: context.actor,
        occurredAt: now,
      },
    );
    return {
      movement: {
        type: 'CASH_CAPTURED' as const,
        paymentId,
        orderId: order.id,
        amountCents: amount,
      },
      journalId: journal.transactionId,
      saved: { paymentId, orderRevision, changeCents, remainingCents },
    };
  }
}
