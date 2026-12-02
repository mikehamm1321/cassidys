import { createHash } from 'node:crypto';
import {
  NoSaleRequestSchema,
  NoSaleResultSchema,
  RegisterStateSchema,
  SetRegisterDrawerRequestSchema,
  type DrawerOpenReason,
  type NoSaleResult,
  type RegisterState,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Selectable, Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database, DrawerOpensTable, PrintersTable } from '../schema';

/**
 * A request to open the drawer is sent within this long or never: with the printer or the
 * hardware service away, the drawer stays shut (the cashier uses the key) instead of opening
 * later with nobody standing at it.
 */
export const DRAWER_OPEN_WINDOW_MS = 15_000;

export class RegisterError extends Error {
  constructor(
    readonly kind:
      | 'FORBIDDEN'
      | 'NO_DRAWER'
      | 'PRINTER_NOT_FOUND'
      | 'PRINTER_UNSUPPORTED'
      | 'DEVICE_NOT_FOUND'
      | 'KEY_REUSED'
      | 'APPROVAL_SPENT',
  ) {
    super(
      {
        FORBIDDEN: 'Opening the register needs the PIN of a cashier or a manager',
        NO_DRAWER:
          'This terminal has no cash drawer set up, or its printer is turned off. A manager sets it in the Print manager',
        PRINTER_NOT_FOUND: 'Printer not found',
        PRINTER_UNSUPPORTED:
          'The cash drawer can only be opened through a network printer for now. A printer on a Windows queue could open it late; ask support',
        DEVICE_NOT_FOUND: 'Terminal not found',
        KEY_REUSED: 'This request was already used for a different opening',
        APPROVAL_SPENT: 'The approval was used or has expired; ask again',
      }[kind],
    );
  }
}

export interface RegisterActor {
  employeeId: string;
  deviceId: string;
}

export interface NoSaleContext {
  actor: RegisterActor;
  /** One key per press, from the terminal; a repeat answers with the saved opening. */
  key: string;
  canNoSale: boolean;
  /** An approval (a PIN that may open the register) for one opening from this session's terminal. */
  approval?: { overrideId: string; sessionId: string; challenge: string };
}

export interface ClaimedDrawerOpen extends Selectable<DrawerOpensTable> {
  printer: Selectable<PrintersTable>;
}

type Executor = Db | Transaction<Database>;

/** The drawer a transaction may ask to open, with the rows it refers to held (see `hold`). */
export interface HeldDrawer {
  printerId: string;
  printerName: string;
}

/**
 * A drawer command is its own few bytes sent straight to the printer, once. A Windows print
 * queue keeps a job for a printer that is switched off and delivers it when the printer is
 * back: the drawer would open late, with nobody at it. Until the queue's job can be
 * cancelled in time (needs the shop's printer, Q-08), only network printers open a drawer.
 */
const opensDrawers = (printer: { enabled: boolean; transport: string }) =>
  printer.enabled && printer.transport === 'TCP';

/**
 * M6-T11: the register's cash drawer. The drawer hangs on a printer's drawer port; each
 * terminal at a register names that printer. `drawer_opens` is the log of every opening
 * asked for (who, where, why) and the queue the hardware service sends from. No device I/O
 * happens here.
 */
export class RegisterStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  private static async drawerOf(
    executor: Executor,
    locationId: string,
    deviceId: string,
  ): Promise<NonNullable<RegisterState['drawer']> | null> {
    const row = await executor
      .selectFrom('devices as d')
      .innerJoin('printers as p', (join) =>
        join.onRef('p.id', '=', 'd.drawer_printer_id').onRef('p.location_id', '=', 'd.location_id'),
      )
      .select(['p.id', 'p.name', 'p.enabled', 'p.transport'])
      .where('d.location_id', '=', locationId)
      .where('d.id', '=', deviceId)
      .where('d.revoked_at', 'is', null)
      .executeTakeFirst();
    return row ? { printerId: row.id, printerName: row.name, usable: opensDrawers(row) } : null;
  }

  /**
   * For a transaction that will lock the location row (recording a payment) and may then
   * ask for the drawer: call this BEFORE that lock. It finds this terminal's usable drawer
   * and takes, now, the shared row locks the later insert into `drawer_opens` needs (the
   * terminal, its printer, the employee). Printing code locks a printer row and then writes
   * rows that refer to the location; taking the printer after the location would let the
   * two wait on each other and one of them, perhaps the payment, be aborted.
   */
  static async hold(
    trx: Transaction<Database>,
    locationId: string,
    actor: RegisterActor,
  ): Promise<HeldDrawer | null> {
    const row = await trx
      .selectFrom('devices as d')
      .innerJoin('printers as p', (join) =>
        join.onRef('p.id', '=', 'd.drawer_printer_id').onRef('p.location_id', '=', 'd.location_id'),
      )
      .select(['p.id', 'p.name', 'p.enabled', 'p.transport'])
      .where('d.location_id', '=', locationId)
      .where('d.id', '=', actor.deviceId)
      .where('d.revoked_at', 'is', null)
      .forKeyShare(['d', 'p'])
      .executeTakeFirst();
    if (!row || !opensDrawers(row)) return null;
    const employee = await trx
      .selectFrom('employees')
      .select('id')
      .where('id', '=', actor.employeeId)
      .where('location_id', '=', locationId)
      .forKeyShare()
      .executeTakeFirst();
    return employee ? { printerId: row.id, printerName: row.name } : null;
  }

  async state(locationId: string, deviceId: string): Promise<RegisterState> {
    return RegisterStateSchema.parse({
      drawer: await RegisterStore.drawerOf(this.db, locationId, deviceId),
    });
  }

  /** A manager names the printer this terminal's drawer hangs on (null: none). Audited. */
  async setDrawer(locationId: string, raw: unknown, actor: RegisterActor): Promise<RegisterState> {
    const { printerId } = SetRegisterDrawerRequestSchema.parse(raw);
    return this.db.transaction().execute(async (trx) => {
      const device = await trx
        .selectFrom('devices')
        .select('drawer_printer_id')
        .where('location_id', '=', locationId)
        .where('id', '=', actor.deviceId)
        .where('revoked_at', 'is', null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!device) throw new RegisterError('DEVICE_NOT_FOUND');
      if (printerId !== null) {
        const printer = await trx
          .selectFrom('printers')
          .select(['id', 'transport'])
          .where('location_id', '=', locationId)
          .where('id', '=', printerId)
          .executeTakeFirst();
        if (!printer) throw new RegisterError('PRINTER_NOT_FOUND');
        if (printer.transport !== 'TCP') throw new RegisterError('PRINTER_UNSUPPORTED');
      }
      if (device.drawer_printer_id !== printerId) {
        await trx
          .updateTable('devices')
          .set({ drawer_printer_id: printerId })
          .where('id', '=', actor.deviceId)
          .execute();
        await trx
          .insertInto('audit_logs')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            occurred_at: this.clock.now(),
            actor_employee_id: actor.employeeId,
            device_id: actor.deviceId,
            action: 'REGISTER_DRAWER_SET',
            target_type: 'device',
            target_id: actor.deviceId,
            reason: null,
            details: JSON.stringify({ from: device.drawer_printer_id, to: printerId }),
            request_id: null,
          })
          .execute();
      }
      return RegisterStateSchema.parse({
        drawer: await RegisterStore.drawerOf(trx, locationId, actor.deviceId),
      });
    });
  }

  /**
   * Ask for the drawer of this terminal to open, inside the caller's transaction (a payment
   * being recorded). `drawer` is what `hold` answered before the location was locked: with
   * null (no drawer here, or its printer is off) nothing is written and the payment is
   * recorded all the same.
   */
  static async requestOpen(
    trx: Transaction<Database>,
    ids: IdGen,
    input: {
      locationId: string;
      drawer: HeldDrawer | null;
      actor: RegisterActor;
      reason: Exclude<DrawerOpenReason, 'NO_SALE'>;
      paymentId: string;
      /** Unique per cause, e.g. `payment:<id>`: the same cause never opens twice. */
      key: string;
      now: Date;
    },
  ): Promise<string | null> {
    const drawer = input.drawer;
    if (drawer === null) return null;
    const id = ids.next();
    const row = await trx
      .insertInto('drawer_opens')
      .values({
        id,
        location_id: input.locationId,
        printer_id: drawer.printerId,
        reason: input.reason,
        payment_id: input.paymentId,
        employee_id: input.actor.employeeId,
        device_id: input.actor.deviceId,
        approved_by_employee_id: null,
        note: null,
        request_key: input.key,
        requested_at: input.now,
        expires_at: new Date(input.now.getTime() + DRAWER_OPEN_WINDOW_MS),
      })
      .onConflict((c) => c.columns(['location_id', 'request_key']).doNothing())
      .returning('id')
      .executeTakeFirst();
    return row?.id ?? null;
  }

  /**
   * "No sale": open the drawer without a payment. Always on record: the opening itself and
   * an audit row with who pressed it (and whose PIN approved it, for staff who may not).
   */
  async noSale(locationId: string, raw: unknown, context: NoSaleContext): Promise<NoSaleResult> {
    if (!context.canNoSale && context.approval === undefined) throw new RegisterError('FORBIDDEN');
    const request = NoSaleRequestSchema.parse(raw);
    // The key is only ever stored hashed; the route's own limit on the header is tighter.
    if (!context.key.trim() || context.key.length > 512) throw new RegisterError('KEY_REUSED');
    const actor = context.actor;
    const key = `no-sale:${createHash('sha256').update(context.key).digest('hex')}`;
    return this.db.transaction().execute(async (trx) => {
      // One press at a time per terminal. A weak lock: a payment recorded on this terminal
      // meanwhile (its drawer request refers to the terminal) never waits behind it.
      const device = await trx
        .selectFrom('devices')
        .select('id')
        .where('location_id', '=', locationId)
        .where('id', '=', actor.deviceId)
        .where('revoked_at', 'is', null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!device) throw new RegisterError('DEVICE_NOT_FOUND');
      const prior = await trx
        .selectFrom('drawer_opens as o')
        .innerJoin('printers as p', 'p.id', 'o.printer_id')
        .select(['o.id', 'o.requested_at', 'o.employee_id', 'o.device_id', 'o.note', 'p.name'])
        .where('o.location_id', '=', locationId)
        .where('o.request_key', '=', key)
        .executeTakeFirst();
      if (prior) {
        if (
          prior.employee_id !== actor.employeeId ||
          prior.device_id !== actor.deviceId ||
          prior.note !== (request.note ?? null)
        )
          throw new RegisterError('KEY_REUSED');
        return NoSaleResultSchema.parse({
          drawerOpenId: prior.id,
          requestedAt: new Date(prior.requested_at).toISOString(),
          printerName: prior.name,
        });
      }
      const drawer = await RegisterStore.drawerOf(trx, locationId, actor.deviceId);
      if (!drawer?.usable) throw new RegisterError('NO_DRAWER');
      const now = this.clock.now();
      const id = this.ids.next();
      let approvedBy: string | null = null;
      if (!context.canNoSale) {
        const a = context.approval;
        const used =
          a === undefined
            ? undefined
            : await trx
                .updateTable('manager_overrides')
                .set({ consumed_at: now })
                .where('id', '=', a.overrideId)
                .where('location_id', '=', locationId)
                .where('permission', '=', 'NO_SALE')
                .where('requested_by_session_id', '=', a.sessionId)
                .where('challenge', '=', a.challenge)
                .where('consumed_at', 'is', null)
                .where('expires_at', '>', now)
                .returning('approved_by_employee_id')
                .executeTakeFirst();
        if (used === undefined) throw new RegisterError('APPROVAL_SPENT');
        approvedBy = used.approved_by_employee_id;
        await trx
          .insertInto('audit_logs')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            occurred_at: now,
            actor_employee_id: approvedBy,
            device_id: actor.deviceId,
            action: 'MANAGER_OVERRIDE_USED',
            target_type: 'drawer_open',
            target_id: id,
            reason: null,
            details: JSON.stringify({ overrideId: a?.overrideId ?? null, permission: 'NO_SALE' }),
            request_id: null,
          })
          .execute();
      }
      await trx
        .insertInto('drawer_opens')
        .values({
          id,
          location_id: locationId,
          printer_id: drawer.printerId,
          reason: 'NO_SALE',
          payment_id: null,
          employee_id: actor.employeeId,
          device_id: actor.deviceId,
          approved_by_employee_id: approvedBy,
          note: request.note ?? null,
          request_key: key,
          requested_at: now,
          expires_at: new Date(now.getTime() + DRAWER_OPEN_WINDOW_MS),
        })
        .execute();
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action: 'NO_SALE',
          target_type: 'drawer_open',
          target_id: id,
          reason: request.note ?? null,
          details: JSON.stringify({
            printerId: drawer.printerId,
            approvedBy,
            overrideId: context.canNoSale ? null : (context.approval?.overrideId ?? null),
          }),
          request_id: null,
        })
        .execute();
      return NoSaleResultSchema.parse({
        drawerOpenId: id,
        requestedAt: now.toISOString(),
        printerName: drawer.printerName,
      });
    });
  }

  /**
   * The hardware service takes the oldest waiting request. Before that, requests past their
   * time become EXPIRED, and one a crashed worker left SENDING becomes UNKNOWN: neither is
   * ever sent. A request for a printer that has been turned off waits and then expires.
   */
  async claim(
    locationId: string,
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedDrawerOpen | null> {
    if (!workerId || !Number.isSafeInteger(leaseMs) || leaseMs < 1)
      throw new Error('Invalid drawer lease');
    return this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('drawer_opens')
        .set({ status: 'EXPIRED', last_error: 'NOT_SENT_IN_TIME' })
        .where('location_id', '=', locationId)
        .where('status', '=', 'QUEUED')
        .where('expires_at', '<=', now)
        .execute();
      await trx
        .updateTable('drawer_opens')
        .set({
          status: 'UNKNOWN',
          last_error: 'WORKER_LEASE_EXPIRED',
          locked_by: null,
          locked_at: null,
        })
        .where('location_id', '=', locationId)
        .where('status', '=', 'SENDING')
        .where('locked_at', '<', new Date(now.getTime() - leaseMs))
        .execute();
      const next = await trx
        .selectFrom('drawer_opens as o')
        .innerJoin('printers as p', 'p.id', 'o.printer_id')
        .select('o.id')
        .where('o.location_id', '=', locationId)
        .where('o.status', '=', 'QUEUED')
        .where('p.enabled', '=', true)
        .where('p.transport', '=', 'TCP')
        .orderBy('o.requested_at')
        .orderBy('o.id')
        .forUpdate(['o'])
        .skipLocked()
        .limit(1)
        .executeTakeFirst();
      if (!next) return null;
      const claimed = await trx
        .updateTable('drawer_opens')
        .set({ status: 'SENDING', locked_by: workerId, locked_at: now, attempts: 1 })
        .where('id', '=', next.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const printer = await trx
        .selectFrom('printers')
        .selectAll()
        .where('id', '=', claimed.printer_id)
        .executeTakeFirstOrThrow();
      return { ...claimed, printer };
    });
  }

  /** The one try is over. Answers false when this worker no longer holds the request. */
  async settle(
    open: ClaimedDrawerOpen,
    status: 'SENT' | 'FAILED' | 'UNKNOWN',
    now: Date,
    error: string | null = null,
  ): Promise<boolean> {
    const result = await this.db
      .updateTable('drawer_opens')
      .set({
        status,
        last_error: error?.slice(0, 200) ?? null,
        locked_by: null,
        locked_at: null,
        ...(status === 'SENT' ? { sent_at: now } : {}),
      })
      .where('id', '=', open.id)
      .where('location_id', '=', open.location_id)
      .where('status', '=', 'SENDING')
      .where('locked_by', '=', open.locked_by)
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }
}
