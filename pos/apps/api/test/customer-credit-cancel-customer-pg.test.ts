import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  RecordedCustomerCreditResultSchema,
  type DispatchCommand,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  createDb,
  DispatchStore,
  DriverShiftStore,
  hashPin,
  MenuStore,
  OrderStore,
  resetAndMigrate,
  sql,
  StaffStore,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedCustomer } from './helpers/customer';
import { readyDriver } from './helpers/ready-driver';
import { PINS, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * ADR-0019, two rules around a payment by customer credit
 * (docs/specifications/CUSTOMER_CREDITS.md sections 2 and 5):
 * - a delivery cancelled from its failed run gets its credit back, as the other two cancels do;
 * - an order keeps its customer while a payment by that customer's credit stands on it
 *   (409 CUSTOMER_CREDIT_IN_USE).
 */
const base = testDatabaseBaseUrl();
const id = () => systemIdGen.next();

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}
type Who = 'owner' | 'manager' | 'cashier';
type Res = Awaited<ReturnType<FastifyInstance['inject']>>;

const IN_USE_MESSAGE =
  "This order was paid with this customer's credit. Undo that payment before changing the customer.";

describe.skipIf(!base)('customer credit: the failed-run cancel and the order customer', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  // 19:00 UTC on Tuesday 24 Nov 2026: business date 2026-11-24.
  const clock = fakeClock('2026-11-24T19:00:00Z');
  const location = id();
  let display = 2000;
  let phoneSeq = 1000;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_credit_rules'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: location,
        name: 'Credit rules',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: location, SESSION_IDLE_SECONDS: '3600' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  // ---- fixtures ---------------------------------------------------------------------

  async function customerWithCredit(cents: number, name = 'Dana R.') {
    phoneSeq += 1;
    const phone = `+1559556${String(phoneSeq)}`;
    const selection = await seedCustomer(db, location, staff, { name, phones: [phone] });
    if (cents > 0) await grant(selection.customerId, cents);
    return { ...selection, phone, name };
  }
  /** Just the selection a request or a snapshot carries. */
  const sel = (c: { customerId: string; customerVersion: number }) => ({
    customerId: c.customerId,
    customerVersion: c.customerVersion,
  });
  async function grant(customerId: string, cents: number) {
    const overrideId = id(),
      entryId = id();
    await db
      .insertInto('manager_overrides')
      .values({
        id: overrideId,
        location_id: location,
        approved_by_employee_id: staff.manager.employeeId,
        requested_by_session_id: null,
        device_id: staff.deviceId,
        permission: 'CUSTOMER_CREDIT',
        reason: 'synthetic grant',
        created_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 90_000),
        consumed_at: clock.now(),
        challenge: createHash('sha256').update(`grant ${entryId}`).digest('hex'),
      })
      .execute();
    await db
      .insertInto('customer_credit_entries')
      .values({
        id: entryId,
        location_id: location,
        customer_id: customerId,
        kind: 'GRANT',
        cents,
        order_id: null,
        payment_id: null,
        reason: 'burnt pizza',
        employee_id: staff.cashier.employeeId,
        approved_by_employee_id: staff.manager.employeeId,
        override_id: overrideId,
        device_id: staff.deviceId,
        request_key: `grant:${entryId}`,
        created_at: clock.now(),
      })
      .execute();
  }
  const onFile = async (customerId: string) =>
    Number(
      (
        await sql<{ balance: string }>`SELECT COALESCE(sum(cents),0)::text AS balance
          FROM customer_credit_entries WHERE customer_id = ${customerId}`.execute(db)
      ).rows[0]?.balance,
    );

  /** A delivery written straight into the store, READY for a run, for this customer. */
  async function delivery(
    totalCents: number,
    customer: { customerId: string; customerVersion: number },
  ) {
    const orderId = id();
    const now = clock.now().toISOString();
    const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
    const snapshot: OrderSnapshot = {
      id: orderId,
      locationId: location,
      revision: 1,
      channel: 'PHONE',
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: ++display,
      businessDate: '2026-11-24',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: now,
      submittedAt: now,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      customer: { ...sel(customer), name: 'Dana R.', flags: [] },
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: totalCents,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await new OrderStore(db, clock, systemIdGen).create({
      snapshot,
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
      actor,
      occurredAt: clock.now(),
    });
    return orderId;
  }

  const post = (
    url: string,
    payload: object,
    who: Who = 'cashier',
    key: string = id(),
  ): Promise<Res> =>
    app.inject({
      method: 'POST',
      url: `/v1${url}`,
      payload,
      headers: { ...staff[who].headers, 'idempotency-key': key },
    });
  const code = (res: Res) => `${String(res.statusCode)} ${res.json<ErrorBody>().error.code}`;
  async function payWithPin(body: {
    orderId: string;
    expectedRevision: number;
    amountCents: number;
    dueCents: number;
  }) {
    const asked = await post('/tenders/customer-credit', body);
    expect(asked.statusCode, asked.body).toBe(403);
    const challenge = String(asked.json<ErrorBody>().error.details?.['challenge']);
    const approval = await app.inject({
      method: 'POST',
      url: '/v1/auth/override',
      headers: staff.cashier.headers,
      payload: {
        pin: PINS.manager,
        permission: 'CUSTOMER_CREDIT',
        reason: 'Customer credit',
        challenge,
      },
    });
    expect(approval.statusCode, approval.body).toBe(201);
    const overrideId = approval.json<{ overrideId: string }>().overrideId;
    const res = await post('/tenders/customer-credit', { ...body, overrideId });
    expect(res.statusCode, res.body).toBe(201);
    return RecordedCustomerCreditResultSchema.parse(res.json());
  }
  const state = async (orderId: string) =>
    db
      .selectFrom('orders')
      .select(['fulfillment_status', 'payment_status', 'revision', 'customer_id'])
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow();
  const paymentRows = (orderId: string) =>
    db
      .selectFrom('payments')
      .select(['tender_type', 'amount_cents'])
      .where('order_id', '=', orderId)
      .orderBy('order_revision')
      .execute();
  /** Payments by credit on the order that are neither a reversal nor reversed. */
  const standingCredit = async (orderId: string) =>
    (
      await sql<{ id: string }>`SELECT p.id FROM payments p
        WHERE p.order_id = ${orderId} AND p.tender_type = 'CUSTOMER_CREDIT'
          AND p.reverses_payment_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM payments r WHERE r.reverses_payment_id = p.id)`.execute(db)
    ).rows.length;

  /** A driver clocked in with a bank and an open shift: ready to leave on a run. */
  async function driverShift() {
    const employeeId = id(),
      shiftId = id();
    await new StaffStore(db).createEmployee({
      id: employeeId,
      locationId: location,
      displayName: 'Synthetic driver',
      roleId: 'DRIVER',
      pinHash: await hashPin('4567'),
      now: clock.now(),
    });
    const actor = { deviceId: staff.deviceId, employeeId: staff.owner.employeeId };
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      location,
      { type: 'OPEN', shiftId, employeeId, bankCents: 0 },
      { actor, key: `shift:${shiftId}`, canManage: true },
    );
    await readyDriver(db, { locationId: location, shiftId, employeeId, clock });
    return shiftId;
  }
  const dispatch = (body: object, key: string = id()) =>
    post('/dispatch/commands', body, 'manager', key);

  /**
   * A delivery of $24.02 paid $12.00 by credit, sent on a run, its stop failed: what is left
   * is the manager's resolve. Answers the order, the customer, the run and the command.
   */
  async function failedDeliveryPaidByCredit() {
    const dana = await customerWithCredit(3000);
    const orderId = await delivery(2402, dana);
    await payWithPin({ orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 });
    expect(await onFile(dana.customerId)).toBe(1800);
    const shiftId = await driverShift(),
      runId = id();
    const left = await dispatch({
      type: 'DEPART',
      runId,
      shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId, expectedRevision: 2 }],
    });
    expect(left.statusCode, left.body).toBe(200);
    const failed = await dispatch({
      type: 'REPORT_FAILURE',
      runId,
      expectedVersion: 1,
      orderId,
      expectedRevision: 3,
      reason: 'Nobody home',
    });
    expect(failed.statusCode, failed.body).toBe(200);
    const cancel: DispatchCommand = {
      type: 'RESOLVE_CANCEL',
      runId,
      expectedVersion: 2,
      orderId,
      expectedRevision: 4,
      reason: 'Customer unreachable',
    };
    return { dana, orderId, runId, cancel };
  }

  // ---- 1. the failed-run cancel -----------------------------------------------------------

  it('a delivery cancelled from its failed run gets its credit back on the file, as the person who cancelled', async () => {
    const { dana, orderId, cancel } = await failedDeliveryPaidByCredit();
    const res = await dispatch(cancel);
    expect(res.statusCode, res.body).toBe(200);
    expect(await state(orderId)).toMatchObject({
      fulfillment_status: 'CANCELLED',
      payment_status: 'UNPAID',
      // 5 the cancel, 6 the credit's return.
      revision: 6,
    });
    expect(await onFile(dana.customerId)).toBe(3000);
    expect(await standingCredit(orderId)).toBe(0);
    expect(await paymentRows(orderId)).toEqual([
      { tender_type: 'CUSTOMER_CREDIT', amount_cents: 1200 },
      { tender_type: 'CUSTOMER_CREDIT', amount_cents: -1200 },
    ]);
    const undone = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'reason', 'details'])
      .where('location_id', '=', location)
      .where('action', '=', 'TENDER_UNDONE')
      .where(sql<string>`details->>'orderId'`, '=', orderId)
      .execute();
    expect(undone).toMatchObject([
      {
        actor_employee_id: staff.manager.employeeId,
        reason: 'MONEY_RETURNED',
        details: { tender: 'CUSTOMER_CREDIT', afterCancel: true, overrideId: null },
      },
    ]);
  });

  it('the same resolve sent again changes nothing more, whether its answer was kept or lost', async () => {
    const { dana, orderId, cancel } = await failedDeliveryPaidByCredit();
    const key = id();
    const first = await dispatch(cancel, key);
    expect(first.statusCode, first.body).toBe(200);
    // Answered from the kept response.
    const again = await dispatch(cancel, key);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toEqual(first.json());
    // The hub died before it kept its answer: the command runs again and finds itself done.
    await db.deleteFrom('idempotency_keys').where('key', '=', key).execute();
    const resent = await dispatch(cancel, key);
    expect(resent.statusCode, resent.body).toBe(200);
    expect(resent.json()).toEqual(first.json());
    expect(await onFile(dana.customerId)).toBe(3000);
    expect(await state(orderId)).toMatchObject({ fulfillment_status: 'CANCELLED', revision: 6 });
    expect(await paymentRows(orderId)).toEqual([
      { tender_type: 'CUSTOMER_CREDIT', amount_cents: 1200 },
      { tender_type: 'CUSTOMER_CREDIT', amount_cents: -1200 },
    ]);
  });

  it('a resolve sent again after the return had failed puts the credit back then', async () => {
    const { dana, orderId, cancel } = await failedDeliveryPaidByCredit();
    const key = id();
    // The hub died right after the cancel was committed, before the credit went back: the
    // cancel is written straight through the store, under the key the route would use.
    await new DispatchStore(db, clock, systemIdGen).execute(location, cancel, {
      actor: { deviceId: staff.deviceId, employeeId: staff.manager.employeeId },
      key: `${staff.deviceId}:${staff.manager.employeeId}:${key}`,
      canManage: true,
    });
    expect(await state(orderId)).toMatchObject({ fulfillment_status: 'CANCELLED', revision: 5 });
    expect(await onFile(dana.customerId)).toBe(1800);
    const resent = await dispatch(cancel, key);
    expect(resent.statusCode, resent.body).toBe(200);
    expect(await onFile(dana.customerId)).toBe(3000);
    expect(await standingCredit(orderId)).toBe(0);
  });

  it('when the credit cannot be put back the failed-run cancel still stands and the payment stays', async () => {
    const { orderId, cancel, dana } = await failedDeliveryPaidByCredit();
    const paymentId = (
      await db
        .selectFrom('payments')
        .select('id')
        .where('order_id', '=', orderId)
        .executeTakeFirstOrThrow()
    ).id;
    // The entry that says whose credit paid is gone, as after that customer's erasure.
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('cassidys.privacy_erasure', ${dana.customerId}, true)`.execute(
        trx,
      );
      await trx.deleteFrom('customer_credit_entries').where('payment_id', '=', paymentId).execute();
    });
    const res = await dispatch(cancel);
    expect(res.statusCode, res.body).toBe(200);
    expect(await state(orderId)).toMatchObject({
      fulfillment_status: 'CANCELLED',
      payment_status: 'PARTIALLY_PAID',
      revision: 5,
    });
    expect(await paymentRows(orderId)).toEqual([
      { tender_type: 'CUSTOMER_CREDIT', amount_cents: 1200 },
    ]);
    expect(await standingCredit(orderId)).toBe(1);
  });

  // ---- 2. the order's customer ------------------------------------------------------------

  /** A pickup made and sent through the hub for this customer, priced by the hub. */
  async function hubOrder(customer: { customerId: string; customerVersion: number }) {
    const ok = (res: Res) => {
      expect(res.statusCode, res.body).toBeLessThan(300);
      return res.json<OrderSnapshot>();
    };
    const draft = ok(
      await post('/orders', {
        channel: 'COUNTER',
        customer: sel(customer),
        fulfillment: { type: 'PICKUP' },
        cart: {
          lines: [
            { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
          ],
          couponCodes: [],
        },
      }),
    );
    const sent = ok(await post(`/orders/${draft.id}/submit`, { expectedRevision: 1 }));
    if (!sent.quote.ok) throw new Error('the hub could not price the test order');
    return { orderId: sent.id, revision: sent.revision, totalCents: sent.quote.totalCents };
  }
  const select = (
    orderId: string,
    expectedRevision: number,
    selection: { customerId: string; customerVersion: number } | null,
  ) =>
    post(`/orders/${orderId}/revise`, {
      expectedRevision,
      events: [{ type: 'CustomerSelected', selection: selection && sel(selection) }],
    });
  const eventCount = async (orderId: string) =>
    (await db.selectFrom('order_events').select('id').where('order_id', '=', orderId).execute())
      .length;
  const customerCount = async () =>
    (await db.selectFrom('customers').select('id').where('location_id', '=', location).execute())
      .length;

  it('with a payment by credit standing, the order keeps its customer: another one or none is refused, nothing saved', async () => {
    const dana = await customerWithCredit(5000);
    const other = await customerWithCredit(0, 'Sam K.');
    const { orderId, revision, totalCents } = await hubOrder(dana);
    const paid = await payWithPin({
      orderId,
      expectedRevision: revision,
      amountCents: 1000,
      dueCents: totalCents,
    });
    const before = { order: await state(orderId), events: await eventCount(orderId) };
    expect(before.order.customer_id).toBe(dana.customerId);
    const customers = await customerCount();
    for (const res of [
      await select(orderId, paid.orderRevision, other),
      await select(orderId, paid.orderRevision, null),
      // Typed in by name and phone (Q-94): a new file would be made for it, so it is refused
      // before anything is made.
      await post(`/orders/${orderId}/revise`, {
        expectedRevision: paid.orderRevision,
        events: [{ type: 'CustomerTyped', name: 'Pat Q.', phone: '+15595559876' }],
      }),
    ]) {
      expect(code(res), res.body).toBe('409 CUSTOMER_CREDIT_IN_USE');
      expect(res.json<ErrorBody>().error.message).toBe(IN_USE_MESSAGE);
    }
    expect(await state(orderId)).toEqual(before.order);
    expect(await eventCount(orderId)).toBe(before.events);
    expect(await customerCount()).toBe(customers);
    expect(await onFile(dana.customerId)).toBe(4000);
  });

  it('with a payment by credit standing, choosing the same customer again (another phone, a new version) still works', async () => {
    const dana = await customerWithCredit(5000);
    const { orderId, revision, totalCents } = await hubOrder(dana);
    const paid = await payWithPin({
      orderId,
      expectedRevision: revision,
      amountCents: 1000,
      dueCents: totalCents,
    });
    const res = await select(orderId, paid.orderRevision, dana);
    expect(res.statusCode, res.body).toBe(200);
    const typed = await post(`/orders/${orderId}/revise`, {
      expectedRevision: paid.orderRevision + 1,
      events: [{ type: 'CustomerTyped', name: dana.name, phone: dana.phone }],
    });
    expect(typed.statusCode, typed.body).toBe(200);
    expect((await state(orderId)).customer_id).toBe(dana.customerId);
  });

  it('once the payment by credit is undone, the customer may change again', async () => {
    const dana = await customerWithCredit(5000);
    const other = await customerWithCredit(0, 'Sam K.');
    const { orderId, revision, totalCents } = await hubOrder(dana);
    const paid = await payWithPin({
      orderId,
      expectedRevision: revision,
      amountCents: 1000,
      dueCents: totalCents,
    });
    const undo = await post(
      '/tenders/undo',
      {
        paymentId: paid.paymentId,
        orderId,
        expectedRevision: paid.orderRevision,
        reason: 'NOT_PAID',
      },
      'manager',
    );
    expect(undo.statusCode, undo.body).toBe(201);
    const res = await select(orderId, paid.orderRevision + 1, other);
    expect(res.statusCode, res.body).toBe(200);
    expect((await state(orderId)).customer_id).toBe(other.customerId);
    const off = await select(orderId, paid.orderRevision + 2, null);
    expect(off.statusCode, off.body).toBe(200);
    expect((await state(orderId)).customer_id).toBeNull();
  });

  it('an order partly paid in cash, never by credit, changes its customer as before', async () => {
    const dana = await customerWithCredit(0);
    const other = await customerWithCredit(0, 'Sam K.');
    const { orderId, revision, totalCents } = await hubOrder(dana);
    const cash = await post('/tenders', {
      orderId,
      expectedRevision: revision,
      tender: 'CASH',
      amountCents: 500,
      dueCents: totalCents,
      tenderedCents: 500,
    });
    expect(cash.statusCode, cash.body).toBe(201);
    // A held payment holds the total, not the customer: the hub reprices, the total is the
    // same, and the change is saved.
    const res = await select(orderId, revision + 1, other);
    expect(res.statusCode, res.body).toBe(200);
    expect((await state(orderId)).customer_id).toBe(other.customerId);
    const off = await select(orderId, revision + 2, null);
    expect(off.statusCode, off.body).toBe(200);
    expect((await state(orderId)).customer_id).toBeNull();
  });
});
