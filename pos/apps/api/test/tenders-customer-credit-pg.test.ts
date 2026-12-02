import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  BusinessDayReviewSchema,
  OrderTendersSchema,
  RecordedCustomerCreditResultSchema,
  RecordedTenderResultSchema,
  RefundedTenderResultSchema,
  UndoneTenderResultSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  createDb,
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
import { loginWithPin, PINS, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';

/**
 * ADR-0019 (owner, 2026-11-24): paying an order with the credit on its customer's file,
 * over HTTP: `POST /v1/tenders/customer-credit`. A manager's PIN every time, asked only
 * after every other check; the credit comes back by an undo or when the order is cancelled.
 * The rules: docs/specifications/CUSTOMER_CREDITS.md sections 3 and 5.
 */
const base = testDatabaseBaseUrl();
const id = () => systemIdGen.next();

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}
type Who = 'owner' | 'manager' | 'cashier';

describe.skipIf(!base)('paying with customer credit over HTTP (ADR-0019)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  let cook: Record<string, string>;
  // 19:00 UTC on Tuesday 24 Nov 2026: business date 2026-11-24.
  const clock = fakeClock('2026-11-24T19:00:00Z');
  const location = id();
  // Fixture orders are numbered well above the ones the hub hands out itself this day.
  let display = 1000;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_customer_credit'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: location,
        name: 'Credit',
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
      // A long idle time: one test moves the clock past an approval's 90 seconds.
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: location, SESSION_IDLE_SECONDS: '3600' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    const cookId = id();
    await new StaffStore(db).createEmployee({
      id: cookId,
      locationId: location,
      displayName: 'Cook',
      roleId: 'COOK',
      pinHash: await hashPin('4444'),
      now: clock.now(),
    });
    const { token } = await loginWithPin(app, staff.deviceToken, '4444', cookId);
    cook = staffHeaders(token, staff.deviceToken);
    // A kitchen station, so an order sent through the hub has a ticket a payment could disturb.
    const station = id();
    await db
      .insertInto('kitchen_stations')
      .values({
        id: station,
        location_id: location,
        name: 'Make line',
        mode: 'KDS',
        primary_printer_id: null,
        backup_printer_id: null,
        enabled: true,
      })
      .execute();
    await db
      .insertInto('routing_rules')
      .values({
        id: id(),
        location_id: location,
        station_id: station,
        target_type: 'ALL',
        target_id: null,
      })
      .execute();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  // ---- fixtures ---------------------------------------------------------------------

  /** A customer on file with `cents` of credit (given by hand: giving is another route's work). */
  async function customerWithCredit(cents: number) {
    const selection = await seedCustomer(db, location, staff, {
      name: 'Dana R.',
      phones: [`+1559555${String(1000 + Math.floor(Math.random() * 8999))}`],
    });
    if (cents > 0) await grant(selection.customerId, cents);
    return selection;
  }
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

  /** An order written straight into the store at a status, for a customer unless null. */
  async function order(
    totalCents: number,
    customer: { customerId: string; customerVersion: number } | null,
    fulfillmentStatus: OrderSnapshot['fulfillmentStatus'] = 'READY',
  ) {
    const orderId = id();
    const now = clock.now().toISOString();
    const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
    const snapshot: OrderSnapshot = {
      id: orderId,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      fulfillmentStatus,
      paymentStatus: 'UNPAID',
      // A sent order has its number (a receipt prints it); a draft has none yet.
      displayNumber: fulfillmentStatus === 'DRAFT' ? null : ++display,
      businessDate: '2026-11-24',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: now,
      submittedAt: now,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      ...(customer === null ? {} : { customer: { ...customer, name: 'Dana R.', flags: [] } }),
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
    who: Who | Record<string, string> = 'cashier',
    key: string = id(),
    on: FastifyInstance = app,
  ) =>
    on.inject({
      method: 'POST',
      url: `/v1${url}`,
      payload,
      headers: { ...(typeof who === 'string' ? staff[who].headers : who), 'idempotency-key': key },
    });
  const payCredit = (
    body: object,
    who: Who | Record<string, string> = 'cashier',
    key: string = id(),
    on: FastifyInstance = app,
  ) => post('/tenders/customer-credit', body, who, key, on);
  const code = (res: Awaited<ReturnType<typeof post>>) =>
    `${String(res.statusCode)} ${res.json<ErrorBody>().error.code}`;
  /**
   * The challenge the spec gives for this payment, worked out here by hand (the canonical
   * JSON written out: keys in order, no spaces), not by the hub's own helper.
   */
  const challengeFor = (b: {
    orderId: string;
    expectedRevision: number;
    amountCents: number;
    dueCents: number;
  }) =>
    createHash('sha256')
      .update(
        `{"change":{"action":"PAY","amountCents":${String(b.amountCents)},"dueCents":${String(b.dueCents)},` +
          `"expectedRevision":${String(b.expectedRevision)},"orderId":"${b.orderId}"},"permission":"CUSTOMER_CREDIT"}`,
      )
      .digest('hex');
  /** A PIN typed on the sheet of the session `who`: the approval of one challenge. */
  async function approve(
    challenge: string,
    who: Who = 'cashier',
    pin: string = PINS.manager,
    permission = 'CUSTOMER_CREDIT',
  ) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/override',
      headers: staff[who].headers,
      payload: { pin, permission, reason: 'Customer credit', challenge },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ overrideId: string }>().overrideId;
  }
  /** The whole exchange a terminal makes: ask, get the challenge, type the PIN, pay. */
  async function payWithPin(
    body: { orderId: string; expectedRevision: number; amountCents: number; dueCents: number },
    who: Who = 'cashier',
    on: FastifyInstance = app,
  ) {
    const asked = await payCredit(body, who, id(), on);
    expect(asked.statusCode, asked.body).toBe(403);
    const challenge = asked.json<ErrorBody>().error.details?.['challenge'];
    const overrideId = await approve(String(challenge), who);
    const res = await payCredit({ ...body, overrideId }, who, id(), on);
    expect(res.statusCode, res.body).toBe(201);
    return RecordedCustomerCreditResultSchema.parse(res.json());
  }
  const tendersOf = async (orderId: string) => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/orders/${orderId}/tenders`,
      headers: staff.cashier.headers,
    });
    expect(res.statusCode).toBe(200);
    return OrderTendersSchema.parse(res.json());
  };
  const state = async (orderId: string) =>
    db
      .selectFrom('orders')
      .select(['fulfillment_status', 'payment_status', 'revision'])
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow();
  const paymentRows = (orderId: string) =>
    db
      .selectFrom('payments')
      .select(['tender_type', 'amount_cents'])
      .where('order_id', '=', orderId)
      .orderBy('order_revision')
      .execute();
  const held = async (orderId: string) =>
    (await paymentRows(orderId)).reduce((sum, p) => sum + p.amount_cents, 0);
  /** Rows a payment by credit writes, counted across the shop: a refusal writes none. */
  const written = async () => ({
    payments: (
      await db.selectFrom('payments').select('id').where('location_id', '=', location).execute()
    ).length,
    entries: (
      await db
        .selectFrom('customer_credit_entries')
        .select('id')
        .where('location_id', '=', location)
        .execute()
    ).length,
    commands: (
      await db
        .selectFrom('money_commands')
        .select('id')
        .where('location_id', '=', location)
        .execute()
    ).length,
    spent: (
      await db
        .selectFrom('manager_overrides')
        .select('id')
        .where('location_id', '=', location)
        .where('consumed_at', 'is not', null)
        .execute()
    ).length,
  });

  // ---- the PIN --------------------------------------------------------------------------

  it('asks for a manager PIN every time, whoever is signed in, with the challenge of exactly this payment; nothing is recorded', async () => {
    const dana = await customerWithCredit(5000);
    const orderId = await order(2402, dana);
    const body = { orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 };
    const before = await written();
    for (const who of ['cashier', 'manager', 'owner'] as const) {
      const res = await payCredit(body, who);
      expect(res.statusCode, who).toBe(403);
      expect(res.json<ErrorBody>().error, who).toMatchObject({
        code: 'PERMISSION_DENIED',
        details: {
          permission: 'CUSTOMER_CREDIT',
          overridable: true,
          challenge: challengeFor(body),
        },
      });
    }
    // Another amount, balance or revision is another challenge.
    const other = await payCredit({ ...body, amountCents: 1199 });
    expect(other.json<ErrorBody>().error.details?.['challenge']).toBe(
      challengeFor({ ...body, amountCents: 1199 }),
    );
    expect(challengeFor({ ...body, amountCents: 1199 })).not.toBe(challengeFor(body));
    expect(await written()).toEqual(before);
    expect((await state(orderId)).payment_status).toBe('UNPAID');
    expect(await onFile(dana.customerId)).toBe(5000);
  });

  it('with the approval the payment is recorded: partly paid, then paid; the file lower; who approved on record', async () => {
    const dana = await customerWithCredit(1200);
    const orderId = await order(2402, dana);
    const body = { orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 };
    const asked = await payCredit(body);
    const overrideId = await approve(String(asked.json<ErrorBody>().error.details?.['challenge']));
    const res = await payCredit({ ...body, overrideId });
    expect(res.statusCode, res.body).toBe(201);
    const saved = RecordedCustomerCreditResultSchema.parse(res.json());
    expect(saved).toMatchObject({
      orderId,
      orderRevision: 2,
      amountCents: 1200,
      remainingCents: 1202,
      balanceCents: 0,
    });
    expect((await state(orderId)).payment_status).toBe('PARTIALLY_PAID');
    expect(await onFile(dana.customerId)).toBe(0);
    // Listed as its own kind, with what can be done to it.
    const list = await tendersOf(orderId);
    expect(list.dueCents).toBe(1202);
    expect(list.payments).toMatchObject([
      {
        paymentId: saved.paymentId,
        tender: 'CUSTOMER_CREDIT',
        originalTender: 'CUSTOMER_CREDIT',
        amountCents: 1200,
        recordedBy: 'Cashier',
        undone: false,
        canUndo: true,
        undoReasons: ['WRONG_BUTTON', 'NOT_PAID', 'MONEY_RETURNED'],
        canRefund: false,
      },
    ]);
    // The rest in cash: paid, to the cent.
    const rest = await post('/tenders', {
      orderId,
      expectedRevision: 2,
      tender: 'CASH',
      amountCents: 1202,
      dueCents: 1202,
      tenderedCents: 2000,
    });
    expect(rest.statusCode, rest.body).toBe(201);
    expect(RecordedTenderResultSchema.parse(rest.json())).toMatchObject({
      changeCents: 798,
      remainingCents: 0,
    });
    expect((await state(orderId)).payment_status).toBe('PAID');
    expect(await paymentRows(orderId)).toEqual([
      { tender_type: 'CUSTOMER_CREDIT', amount_cents: 1200 },
      { tender_type: 'CASH', amount_cents: 1202 },
    ]);
    // Who pressed, who approved, how much, whose file: ids and cents, no name, no reason.
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'reason', 'details'])
      .where('target_id', '=', saved.paymentId)
      .orderBy('action')
      .execute();
    expect(audit).toMatchObject([
      {
        action: 'CUSTOMER_CREDIT_USED',
        actor_employee_id: staff.cashier.employeeId,
        reason: null,
        details: {
          orderId,
          customerId: dana.customerId,
          amountCents: 1200,
          approvedBy: staff.manager.employeeId,
          overrideId,
        },
      },
      { action: 'MANAGER_OVERRIDE_USED', actor_employee_id: staff.manager.employeeId },
    ]);
    expect(JSON.stringify(audit)).not.toContain('Dana');
  });

  it('a signed-in manager or owner types a PIN too: holding the permission skips nothing, and their own PIN approves', async () => {
    for (const [who, pin] of [
      ['manager', PINS.manager],
      ['owner', PINS.owner],
    ] as const) {
      const dana = await customerWithCredit(1000);
      const orderId = await order(1000, dana);
      const body = { orderId, expectedRevision: 1, amountCents: 1000, dueCents: 1000 };
      const asked = await payCredit(body, who);
      expect(code(asked), who).toBe('403 PERMISSION_DENIED');
      expect((await state(orderId)).payment_status, who).toBe('UNPAID');
      const overrideId = await approve(
        String(asked.json<ErrorBody>().error.details?.['challenge']),
        who,
        pin,
      );
      const res = await payCredit({ ...body, overrideId }, who);
      expect(res.statusCode, res.body).toBe(201);
      expect((await state(orderId)).payment_status, who).toBe('PAID');
      expect(await onFile(dana.customerId), who).toBe(0);
    }
    // A cashier's PIN approves nothing.
    const dana = await customerWithCredit(1000);
    const orderId = await order(1000, dana);
    const body = { orderId, expectedRevision: 1, amountCents: 1000, dueCents: 1000 };
    const refused = await app.inject({
      method: 'POST',
      url: '/v1/auth/override',
      headers: staff.cashier.headers,
      payload: {
        pin: PINS.cashier,
        permission: 'CUSTOMER_CREDIT',
        reason: 'Customer credit',
        challenge: challengeFor(body),
      },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json<ErrorBody>().error.code).toBe('OVERRIDE_DENIED');
  });

  it('every other check comes before the PIN: what would be refused is refused, never sent to a manager', async () => {
    const dana = await customerWithCredit(1000);
    const orderId = await order(2402, dana);
    const good = { orderId, expectedRevision: 1, amountCents: 1000, dueCents: 2402 };
    const before = await written();
    // With no approval named, and with one that could never be spent: the same answers.
    for (const extra of [{}, { overrideId: id() }]) {
      const ask = async (over: object) => code(await payCredit({ ...good, ...extra, ...over }));
      const short = await payCredit({ ...good, ...extra, amountCents: 1001 });
      expect(code(short)).toBe('409 CUSTOMER_CREDIT_SHORT');
      expect(short.json<ErrorBody>().error.details).toEqual({ balanceCents: 1000 });
      expect(await ask({ orderId: await order(2402, null) })).toBe(
        '422 CUSTOMER_CREDIT_NEEDS_CUSTOMER',
      );
      expect(await ask({ expectedRevision: 2 })).toBe('409 TENDER_CONFLICT');
      expect(await ask({ dueCents: 2000 })).toBe('409 TENDER_AMOUNT_MISMATCH');
      expect(await ask({ amountCents: 2403, dueCents: 2403 })).toBe('409 TENDER_AMOUNT_MISMATCH');
      expect(await ask({ orderId: id() })).toBe('404 TENDER_NOT_FOUND');
      for (const status of ['DRAFT', 'CANCELLED', 'COMPLETED'] as const)
        expect(await ask({ orderId: await order(2402, dana, status) }), status).toBe(
          '409 TENDER_ORDER_UNAVAILABLE',
        );
      // The request's own shape: more than the balance named, no balance, a kind, a tip.
      expect(await ask({ amountCents: 2403 })).toBe('400 VALIDATION_FAILED');
      expect(await ask({ dueCents: undefined })).toBe('400 VALIDATION_FAILED');
      expect(await ask({ amountCents: 10.5 })).toBe('400 VALIDATION_FAILED');
      expect(await ask({ tender: 'CUSTOMER_CREDIT' })).toBe('400 VALIDATION_FAILED');
      expect(await ask({ tipCents: 100 })).toBe('400 VALIDATION_FAILED');
    }
    // An order already paid another way.
    const paid = await order(500, dana);
    expect(
      (
        await post('/tenders', {
          orderId: paid,
          expectedRevision: 1,
          tender: 'CREDIT',
          amountCents: 500,
        })
      ).statusCode,
    ).toBe(201);
    expect(
      code(
        await payCredit({ orderId: paid, expectedRevision: 2, amountCents: 500, dueCents: 500 }),
      ),
    ).toBe('409 TENDER_ORDER_UNAVAILABLE');
    expect(await written()).toEqual({
      ...before,
      payments: before.payments + 1,
      commands: before.commands + 1,
    });
    // Only the payment that would be recorded is sent to a manager.
    expect(code(await payCredit(good))).toBe('403 PERMISSION_DENIED');
    // A cook cannot record payments at all, and a stranger is not let in.
    const byCook = await payCredit(good, cook);
    expect(byCook.statusCode).toBe(403);
    expect(byCook.json<ErrorBody>().error).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { permission: 'PAYMENT_RECORD' },
    });
    expect(
      (await app.inject({ method: 'POST', url: '/v1/tenders/customer-credit', payload: good }))
        .statusCode,
    ).toBe(401);
    const noKey = await app.inject({
      method: 'POST',
      url: '/v1/tenders/customer-credit',
      payload: good,
      headers: staff.cashier.headers,
    });
    expect(noKey.json<ErrorBody>().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('an approval of another permission, another amount, another session, expired or already spent is refused, and nothing is written', async () => {
    const dana = await customerWithCredit(5000);
    const orderId = await order(2402, dana);
    const body = { orderId, expectedRevision: 1, amountCents: 1000, dueCents: 2402 };
    const before = await written();
    const refusedWith = async (
      overrideId: string,
      payload: object = body,
      who: Who = 'cashier',
    ) => {
      const res = await payCredit({ ...payload, overrideId }, who);
      expect(code(res)).toBe('403 TENDER_APPROVAL_SPENT');
      expect((await state(orderId)).payment_status).toBe('UNPAID');
      expect(await onFile(dana.customerId)).toBe(5000);
    };
    // Approved as something else (the same challenge, another permission).
    await refusedWith(await approve(challengeFor(body), 'cashier', PINS.manager, 'REFUND'));
    // Approved for another amount.
    await refusedWith(await approve(challengeFor({ ...body, amountCents: 900 })));
    await refusedWith(await approve(challengeFor(body)), { ...body, amountCents: 900 });
    // Asked from the manager's own session, used from the cashier's (and the reverse).
    await refusedWith(await approve(challengeFor(body), 'manager'));
    await refusedWith(await approve(challengeFor(body), 'cashier'), body, 'manager');
    // Ninety seconds on.
    const late = await approve(challengeFor(body));
    clock.advance(91_000);
    await refusedWith(late);
    expect(await written()).toEqual(before);
    // The right one, in time: recorded, and spent with it.
    const overrideId = await approve(challengeFor(body));
    const res = await payCredit({ ...body, overrideId });
    expect(res.statusCode, res.body).toBe(201);
    expect(await written()).toEqual({
      payments: before.payments + 1,
      entries: before.entries + 1,
      commands: before.commands + 1,
      spent: before.spent + 1,
    });
    // It does not pay the next part too.
    const next = await payCredit({
      orderId,
      expectedRevision: 2,
      amountCents: 1000,
      dueCents: 1402,
      overrideId,
    });
    expect(code(next)).toBe('403 TENDER_APPROVAL_SPENT');
    expect(await onFile(dana.customerId)).toBe(4000);
  });

  // ---- one press ------------------------------------------------------------------------

  it('the same press again answers the same and records once; the key with another body is refused', async () => {
    const dana = await customerWithCredit(3000);
    const orderId = await order(2402, dana);
    const body = { orderId, expectedRevision: 1, amountCents: 2402, dueCents: 2402 };
    const overrideId = await approve(challengeFor(body));
    const key = id();
    const first = await payCredit({ ...body, overrideId }, 'cashier', key);
    expect(first.statusCode, first.body).toBe(201);
    const before = await written();
    const again = await payCredit({ ...body, overrideId }, 'cashier', key);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(await written()).toEqual(before);
    expect(await onFile(dana.customerId)).toBe(598);
    expect(await paymentRows(orderId)).toHaveLength(1);
    const reused = await payCredit({ ...body, amountCents: 100, overrideId }, 'cashier', key);
    expect(code(reused)).toBe('422 IDEMPOTENCY_KEY_REUSED');
    expect(await written()).toEqual(before);
    // The hub died before it kept its answer (the request layer has forgotten the key): the
    // payment's own record still answers the same press, with or without the approval named,
    // and refuses the key for anything else.
    const forget = () => db.deleteFrom('idempotency_keys').where('key', '=', key).execute();
    await forget();
    const replayed = await payCredit({ ...body, overrideId }, 'cashier', key);
    expect(replayed.statusCode, replayed.body).toBe(201);
    expect(replayed.json()).toEqual(first.json());
    await forget();
    const unnamed = await payCredit(body, 'cashier', key);
    expect(unnamed.statusCode, unnamed.body).toBe(201);
    expect(unnamed.json()).toEqual(first.json());
    await forget();
    expect(code(await payCredit({ ...body, amountCents: 100, overrideId }, 'cashier', key))).toBe(
      '422 TENDER_KEY_REUSED',
    );
    await forget();
    expect(code(await payCredit({ ...body, amountCents: 100 }, 'cashier', key))).toBe(
      '422 TENDER_KEY_REUSED',
    );
    expect(await written()).toEqual(before);
    expect(await onFile(dana.customerId)).toBe(598);
    expect((await state(orderId)).payment_status).toBe('PAID');
  });

  // ---- the kitchen ----------------------------------------------------------------------

  it('an order made through the hub: the kitchen is not told of a payment by credit, even when its routes changed since', async () => {
    const dana = await customerWithCredit(100_000);
    const ok = (res: Awaited<ReturnType<typeof post>>) => {
      expect(res.statusCode, res.body).toBeLessThan(300);
      return res.json<OrderSnapshot>();
    };
    const draft = ok(
      await post('/orders', {
        channel: 'COUNTER',
        customer: dana,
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
    const fired = ok(
      await post(`/orders/${sent.id}/fulfillment`, {
        expectedRevision: sent.revision,
        action: 'FIRE',
      }),
    );
    const tickets = () =>
      db
        .selectFrom('production_tickets')
        .select(['id', 'kind', 'status', 'order_revision', 'version'])
        .where('order_id', '=', fired.id)
        .orderBy('id')
        .execute();
    const made = await tickets();
    expect(made.length).toBeGreaterThan(0);
    const due = (await tendersOf(fired.id)).dueCents;
    expect(due).toBeGreaterThan(0);
    // The kitchen's routes are taken away after the order was sent. A change the kitchen is
    // told of would now be refused (routing is not set up); a payment is not such a change.
    const routes = await db
      .selectFrom('routing_rules')
      .selectAll()
      .where('location_id', '=', location)
      .execute();
    await db.deleteFrom('routing_rules').where('location_id', '=', location).execute();
    try {
      const saved = await payWithPin({
        orderId: fired.id,
        expectedRevision: fired.revision,
        amountCents: due,
        dueCents: due,
      });
      expect(saved.remainingCents).toBe(0);
    } finally {
      await db.insertInto('routing_rules').values(routes).execute();
    }
    expect(await tickets()).toEqual(made);
    // PAID, not COMPED: the order was sold at its full price and tax.
    expect(await state(fired.id)).toMatchObject({
      payment_status: 'PAID',
      fulfillment_status: 'IN_PRODUCTION',
    });
    expect(await onFile(dana.customerId)).toBe(100_000 - due);
  });

  // ---- taking it back -------------------------------------------------------------------

  it('an undo puts the credit back and answers with the kind it took back', async () => {
    const dana = await customerWithCredit(2402);
    const orderId = await order(2402, dana);
    const saved = await payWithPin({
      orderId,
      expectedRevision: 1,
      amountCents: 2402,
      dueCents: 2402,
    });
    expect(await onFile(dana.customerId)).toBe(0);
    const res = await post(
      '/tenders/undo',
      { paymentId: saved.paymentId, orderId, expectedRevision: 2, reason: 'NOT_PAID' },
      'manager',
    );
    expect(res.statusCode, res.body).toBe(201);
    expect(UndoneTenderResultSchema.parse(res.json())).toMatchObject({
      paymentId: saved.paymentId,
      orderRevision: 3,
      tender: 'CUSTOMER_CREDIT',
      amountCents: 2402,
    });
    expect(await onFile(dana.customerId)).toBe(2402);
    expect((await state(orderId)).payment_status).toBe('UNPAID');
    expect((await tendersOf(orderId)).payments).toMatchObject([
      { tender: 'CUSTOMER_CREDIT', undone: true, canUndo: false },
    ]);
  });

  it('a cancel before the sale: the credit is back on the file right after, the order is cancelled and holds no money', async () => {
    const dana = await customerWithCredit(3000);
    const orderId = await order(2402, dana, 'ACCEPTED');
    await payWithPin({ orderId, expectedRevision: 1, amountCents: 2402, dueCents: 2402 });
    expect(await onFile(dana.customerId)).toBe(598);
    const res = await post(
      `/orders/${orderId}/cancel`,
      { expectedRevision: 2, reason: 'Customer changed their mind' },
      'manager',
    );
    expect(res.statusCode, res.body).toBe(200);
    // The answer is the order as it stands after the return: cancelled, owing nothing held.
    expect(res.json<OrderSnapshot>()).toMatchObject({
      fulfillmentStatus: 'CANCELLED',
      paymentStatus: 'UNPAID',
      revision: 4,
    });
    expect(await state(orderId)).toEqual({
      fulfillment_status: 'CANCELLED',
      payment_status: 'UNPAID',
      revision: 4,
    });
    expect(await onFile(dana.customerId)).toBe(3000);
    expect(await held(orderId)).toBe(0);
    expect(await paymentRows(orderId)).toEqual([
      { tender_type: 'CUSTOMER_CREDIT', amount_cents: 2402 },
      { tender_type: 'CUSTOMER_CREDIT', amount_cents: -2402 },
    ]);
    // Taken back in the name of the person who cancelled, as money given back.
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
    // The day's close has nothing to wait for on this order.
    const review = BusinessDayReviewSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: '/v1/business-days/review?date=2026-11-24',
          headers: staff.manager.headers,
        })
      ).json(),
    );
    expect(
      (review.readiness.cancelledWithPayments ?? []).filter((h) => h.orderId === orderId),
    ).toEqual([]);
  });

  // Note 5 (owner, 2026-11-25) changes this: the counter cash is taken back by the hub too
  // (it used to stay on the order for a person to undo on the payment record).
  it('a cancel of an order paid partly in cash returns the credit and takes back the cash', async () => {
    const dana = await customerWithCredit(1200);
    const orderId = await order(2402, dana, 'ACCEPTED');
    await payWithPin({ orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 });
    expect(
      (
        await post('/tenders', {
          orderId,
          expectedRevision: 2,
          tender: 'CASH',
          amountCents: 1202,
          dueCents: 1202,
          tenderedCents: 1202,
        })
      ).statusCode,
    ).toBe(201);
    const res = await post(
      `/orders/${orderId}/cancel`,
      { expectedRevision: 3, reason: 'Customer left' },
      'manager',
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(await onFile(dana.customerId)).toBe(1200);
    expect(await held(orderId)).toBe(0);
    expect(res.json<OrderSnapshot>().paymentStatus).toBe('UNPAID');
    expect((await tendersOf(orderId)).payments.map((p) => [p.tender, p.undone, p.canUndo])).toEqual(
      [
        ['CUSTOMER_CREDIT', true, false],
        ['CASH', true, false],
      ],
    );
  });

  it('a cancel after the sale of a completed order paid by credit is not refused, and the credit is back', async () => {
    const dana = await customerWithCredit(2402);
    const orderId = await order(2402, dana, 'READY');
    await payWithPin({ orderId, expectedRevision: 1, amountCents: 2402, dueCents: 2402 });
    for (const [expectedRevision, action] of [
      [2, 'PICKED_UP'],
      [3, 'COMPLETED'],
    ] as const)
      expect(
        (await post(`/orders/${orderId}/fulfillment`, { expectedRevision, action })).statusCode,
        action,
      ).toBe(200);
    expect(await state(orderId)).toMatchObject({
      fulfillment_status: 'COMPLETED',
      payment_status: 'PAID',
    });
    expect(await onFile(dana.customerId)).toBe(0);
    const res = await post(
      `/orders/${orderId}/cancel-after-sale`,
      { expectedRevision: 4, reason: 'Customer complaint' },
      'manager',
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<OrderSnapshot>()).toMatchObject({
      fulfillmentStatus: 'CANCELLED',
      paymentStatus: 'UNPAID',
      revision: 6,
    });
    expect(await onFile(dana.customerId)).toBe(2402);
    expect(await held(orderId)).toBe(0);
    // The cancel's own audit row is still written, beside the return's.
    const actions = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('location_id', '=', location)
      .where((eb) =>
        eb.or([eb('target_id', '=', orderId), eb(sql<string>`details->>'orderId'`, '=', orderId)]),
      )
      .where('action', 'in', ['ORDER_CANCELLED_AFTER_SALE', 'TENDER_UNDONE'])
      .orderBy('action')
      .execute();
    expect(actions.map((a) => a.action)).toEqual(['ORDER_CANCELLED_AFTER_SALE', 'TENDER_UNDONE']);
  });

  it('a cancel after the sale sent again after the hub died is put in the audit log the same way, paid by credit or in cash', async () => {
    const rowsWritten: number[] = [];
    for (const byCredit of [false, true]) {
      const dana = await customerWithCredit(1000);
      const orderId = await order(1000, dana, 'READY');
      if (byCredit)
        await payWithPin({ orderId, expectedRevision: 1, amountCents: 1000, dueCents: 1000 });
      else
        expect(
          (
            await post('/tenders', {
              orderId,
              expectedRevision: 1,
              tender: 'CASH',
              amountCents: 1000,
              tenderedCents: 1000,
            })
          ).statusCode,
        ).toBe(201);
      for (const [expectedRevision, action] of [
        [2, 'PICKED_UP'],
        [3, 'COMPLETED'],
      ] as const)
        expect(
          (await post(`/orders/${orderId}/fulfillment`, { expectedRevision, action })).statusCode,
          action,
        ).toBe(200);
      const key = id();
      const body = { expectedRevision: 4, reason: 'Customer complaint' };
      const first = await post(`/orders/${orderId}/cancel-after-sale`, body, 'manager', key);
      expect(first.statusCode, first.body).toBe(200);
      // The hub died before it kept its answer, so the terminal sends the same request again.
      await db.deleteFrom('idempotency_keys').where('key', '=', key).execute();
      const again = await post(`/orders/${orderId}/cancel-after-sale`, body, 'manager', key);
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json<OrderSnapshot>().fulfillmentStatus).toBe('CANCELLED');
      const rows = await db
        .selectFrom('audit_logs')
        .select('details')
        .where('location_id', '=', location)
        .where('action', '=', 'ORDER_CANCELLED_AFTER_SALE')
        .where('target_id', '=', orderId)
        .execute();
      // Each row names the cancel's own revision, never where the order stands afterwards.
      expect(
        rows.map((r) => r.details['revision']),
        String(byCredit),
      ).toEqual(rows.map(() => 5));
      rowsWritten.push(rows.length);
      if (byCredit) {
        // The credit went back once: the second send found nothing left to return.
        expect(await onFile(dana.customerId)).toBe(1000);
        expect(await paymentRows(orderId)).toEqual([
          { tender_type: 'CUSTOMER_CREDIT', amount_cents: 1000 },
          { tender_type: 'CUSTOMER_CREDIT', amount_cents: -1000 },
        ]);
      }
    }
    expect(rowsWritten[0]).toBeGreaterThan(0);
    expect(rowsWritten[1]).toBe(rowsWritten[0]);
  });

  it('when the credit cannot be put back the cancel still stands, and the payment stays on the sheet and holds the day', async () => {
    const dana = await customerWithCredit(2402);
    const orderId = await order(2402, dana, 'ACCEPTED');
    const saved = await payWithPin({
      orderId,
      expectedRevision: 1,
      amountCents: 2402,
      dueCents: 2402,
    });
    // The entry that says whose credit paid is gone, as after that customer's erasure
    // (the only thing that may delete one): the credit has no file to go back to.
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('cassidys.privacy_erasure', ${dana.customerId}, true)`.execute(
        trx,
      );
      await trx
        .deleteFrom('customer_credit_entries')
        .where('payment_id', '=', saved.paymentId)
        .execute();
    });
    const res = await post(
      `/orders/${orderId}/cancel`,
      { expectedRevision: 2, reason: 'Customer changed their mind' },
      'manager',
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<OrderSnapshot>()).toMatchObject({
      fulfillmentStatus: 'CANCELLED',
      paymentStatus: 'PAID',
      revision: 3,
    });
    // Nothing half-done: the payment stands whole, and the Payment sheet still shows it.
    expect(await paymentRows(orderId)).toEqual([
      { tender_type: 'CUSTOMER_CREDIT', amount_cents: 2402 },
    ]);
    expect((await tendersOf(orderId)).payments).toMatchObject([
      { paymentId: saved.paymentId, tender: 'CUSTOMER_CREDIT', undone: false },
    ]);
    // The day's close waits for it, as for any money held on a cancelled order.
    const review = BusinessDayReviewSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: '/v1/business-days/review?date=2026-11-24',
          headers: staff.manager.headers,
        })
      ).json(),
    );
    expect(review.readiness.ready).toBe(false);
    expect(
      (review.readiness.cancelledWithPayments ?? []).filter((h) => h.orderId === orderId),
    ).toMatchObject([{ heldCents: 2402, blocks: true }]);
  });

  // ---- refunds --------------------------------------------------------------------------

  it('on a completed order the cash part is refunded and returns no credit; the credit part is refused in plain words', async () => {
    const dana = await customerWithCredit(1200);
    const orderId = await order(2402, dana, 'READY');
    const credit = await payWithPin({
      orderId,
      expectedRevision: 1,
      amountCents: 1200,
      dueCents: 2402,
    });
    const cash = RecordedTenderResultSchema.parse(
      (
        await post('/tenders', {
          orderId,
          expectedRevision: 2,
          tender: 'CASH',
          amountCents: 1202,
          dueCents: 1202,
          tenderedCents: 1202,
        })
      ).json(),
    );
    for (const [expectedRevision, action] of [
      [3, 'PICKED_UP'],
      [4, 'COMPLETED'],
    ] as const)
      expect(
        (await post(`/orders/${orderId}/fulfillment`, { expectedRevision, action })).statusCode,
        action,
      ).toBe(200);
    const refuse = await post(
      '/tenders/refund',
      {
        paymentId: credit.paymentId,
        orderId,
        expectedRevision: 5,
        amountCents: 100,
        reason: 'Complaint',
      },
      'manager',
    );
    expect(refuse.statusCode).toBe(409);
    expect(refuse.json<ErrorBody>().error).toMatchObject({
      code: 'TENDER_REFUND_CUSTOMER_CREDIT',
      message: 'Customer credit is put back by undoing the payment or cancelling the order',
    });
    const refund = await post(
      '/tenders/refund',
      {
        paymentId: cash.paymentId,
        orderId,
        expectedRevision: 5,
        amountCents: 1202,
        reason: 'Complaint',
      },
      'manager',
    );
    expect(refund.statusCode, refund.body).toBe(201);
    expect(RefundedTenderResultSchema.parse(refund.json())).toMatchObject({
      tender: 'CASH',
      amountCents: 1202,
      remainingCents: 0,
    });
    expect(await onFile(dana.customerId)).toBe(0);
    expect((await state(orderId)).payment_status).toBe('PARTIALLY_REFUNDED');
    expect(
      (await tendersOf(orderId)).payments.map((p) => [p.tender, p.refundedCents, p.canRefund]),
    ).toEqual([
      ['CUSTOMER_CREDIT', 0, false],
      ['CASH', 1202, false],
    ]);
  });

  // ---- the receipt ----------------------------------------------------------------------

  it('with auto-print on, the payment by credit that settles the order queues its receipt once; a part prints nothing', async () => {
    const printerId = id();
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: location,
        name: 'Counter',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        queue_name: null,
        enabled: true,
      })
      .execute();
    await db
      .updateTable('devices')
      .set({ drawer_printer_id: printerId })
      .where('id', '=', staff.deviceId)
      .execute();
    const auto = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: location,
        SESSION_IDLE_SECONDS: '3600',
        RECEIPT_AUTO_PRINT: 'on',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await auto.ready();
    try {
      const jobsOf = (orderId: string) =>
        db
          .selectFrom('print_jobs')
          .select('job_key')
          .where('job_key', 'like', `receipt/${orderId}/%`)
          .execute();
      const drawersBefore = (
        await db
          .selectFrom('drawer_opens')
          .select('id')
          .where('location_id', '=', location)
          .execute()
      ).length;
      const dana = await customerWithCredit(2402);
      const orderId = await order(2402, dana);
      const part = { orderId, expectedRevision: 1, amountCents: 1000, dueCents: 2402 };
      const first = await payCredit(
        { ...part, overrideId: await approve(challengeFor(part)) },
        'cashier',
        id(),
        auto,
      );
      expect(first.statusCode, first.body).toBe(201);
      expect(await jobsOf(orderId)).toHaveLength(0);
      const rest = { orderId, expectedRevision: 2, amountCents: 1402, dueCents: 1402 };
      const overrideId = await approve(challengeFor(rest));
      const key = id();
      expect((await payCredit({ ...rest, overrideId }, 'cashier', key, auto)).statusCode).toBe(201);
      expect((await payCredit({ ...rest, overrideId }, 'cashier', key, auto)).statusCode).toBe(201);
      const jobs = await jobsOf(orderId);
      expect(jobs).toHaveLength(1);
      // Note 13: one automatic receipt per order, its key the order's.
      expect(jobs[0]?.job_key).toMatch(/^receipt\/.+\/auto$/);
      // The terminal has a drawer on that printer: a payment by credit never opens it.
      expect(
        (
          await db
            .selectFrom('drawer_opens')
            .select('id')
            .where('location_id', '=', location)
            .execute()
        ).length,
      ).toBe(drawersBefore);
    } finally {
      await auto.close();
      await db
        .updateTable('devices')
        .set({ drawer_printer_id: null })
        .where('id', '=', staff.deviceId)
        .execute();
    }
  });
});
