/**
 * The Friday-rush release gate (pos-testing skill; BLUEPRINT §15.3, §15.4; M10-T06) against a
 * real hub over HTTP and WebSocket, on its own throwaway database and a free port it picks
 * (never the dev hub's 4000 or the dev database), with the real print spooler sending to a
 * fake printer and the real ordering-service client talking to a fake service.
 *
 *   pnpm --filter @cassidys/test-e2e load                     (TEST_DATABASE_URL must be set)
 *   pnpm --filter @cassidys/test-e2e load -- --seed 20261115 --real-minutes 6
 *   pnpm --filter @cassidys/test-e2e load -- --support off|normal|flood|stop-midway
 *     (the screens' support reporting alongside the rush: support-traffic.ts; without the
 *     flag the rush is unchanged)
 *
 * The seed is printed first; the same seed replays the same plan (plan.ts). The rush runs on a
 * shop clock the hub is given (sim-clock.ts), `--minutes` of shop time (90) in
 * `--real-minutes` of wall time (6). Afterwards the day is closed and books.ts holds the
 * hub's books against what the runner did; every failed check fails the run.
 * Writes logs/load-report-<seed>.json (and logs/load-report.json); docs/audits/LOAD_TEST_REPORT.md
 * is written from them by hand, with the machine and the commit.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb, sql, type Db } from '@cassidys/database';
import { checkBooks, type Check, type HubFacts, type RunnerFacts } from './books';
import { LINE_TEMPLATES, line, lunchLines } from './catalogue';
import { Api, Recorder, type Session } from './http';
import { Hub, freePort } from './hub';
import { FakeOrderingService } from './online';
import { makePlan, planCounts, RUSH_START_TIME, SPECIAL_COUNTS, type LineKind } from './plan';
import { FakePrinter, startPrintService } from './printer';
import {
  aiOrder,
  checkUnknownPrints,
  counterBoards,
  driver,
  faults,
  kitchen,
  Ledger,
  makeCustomers,
  retryFailedPrints,
  staffOrder,
  webOrder,
  type RushContext,
  type Sessions,
} from './rush';
import { seedShop, PEOPLE, type DeviceName, type Person, type SeededShop } from './seed';
import { SimClock } from './sim-clock';
import {
  HELD_PRINT_LIMIT_MS,
  measureRows,
  measureTable,
  printSamples,
  type MeasureRow,
} from './stats';
import {
  marginChecks,
  parseSupportMode,
  summarize,
  supportChecks,
  supportFacts,
  supportLines,
  SupportTraffic,
} from './support-traffic';
import { nextFriday } from './when';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const LOGS = join(ROOT, 'logs');
const ZONE = 'America/Los_Angeles';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function signIn(
  api: Api,
  deviceToken: string,
  person: Person,
  employeeId: string,
): Promise<Session> {
  const res = await api.call<{ token: string }>(undefined, 'POST', '/auth/pin', {
    headers: { 'x-device-token': deviceToken },
    body: { pin: PEOPLE[person].pin },
    expect: [201],
  });
  if (res.status !== 201) throw new Error(`Sign-in of ${person} failed (${String(res.status)})`);
  return { name: person, deviceToken, bearer: res.body.token, employeeId, pin: PEOPLE[person].pin };
}

/** The listening terminal: times each sent-to-kitchen change as another terminal sees it. */
async function listen(
  api: Api,
  hub: Hub,
  s: Session,
  topic: string,
  ledger: Ledger,
  rec: Recorder,
): Promise<WebSocket> {
  const ticket = await api.call<{ ticket: string }>(s, 'POST', '/auth/ws-ticket', {});
  const ws = new WebSocket(
    `ws://127.0.0.1:${String(hub.port)}/v1/ws?ticket=${encodeURIComponent(ticket.body.ticket)}`,
  );
  await new Promise<void>((done, fail) => {
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'subscribe', topics: [topic] }));
      done();
    });
    ws.addEventListener('error', () => {
      fail(new Error('WebSocket failed to open'));
    });
  });
  ws.addEventListener('message', (message) => {
    const data = JSON.parse(String(message.data)) as {
      type: string;
      payload?: { orderId?: string; revision?: number };
    };
    if (data.type !== 'event' || data.payload?.orderId === undefined) return;
    const key = `${data.payload.orderId}/${String(data.payload.revision)}`;
    const startedAt = ledger.fireStarted.get(key);
    if (startedAt === undefined) return;
    ledger.fireStarted.delete(key);
    rec.add('update', performance.now() - startedAt);
  });
  return ws;
}

async function collectFacts(
  db: Db,
  api: Api,
  ctx: RushContext,
  shop: SeededShop,
  review: {
    report: {
      businessDate: string;
      periodEnd: string;
      totals: HubFacts['close'];
      noSaleCount: number;
    };
    readiness: Record<string, unknown>;
  },
  closed: HubFacts['closed'],
): Promise<HubFacts> {
  const loc = shop.locationId;
  const orders = await db
    .selectFrom('orders')
    .select([
      'id',
      'business_date',
      'fulfillment_status',
      'payment_status',
      'fulfillment_type',
      'scheduled_at',
      'display_number',
      'subtotal_cents',
      'discount_cents',
      'tax_cents',
      'fee_cents',
      'total_cents',
    ])
    .where('location_id', '=', loc)
    .execute();
  const due = new Map<string, number>();
  for (const o of orders) {
    const t = await api.call<{ dueCents: number }>(
      ctx.sessions.office,
      'GET',
      `/orders/${o.id}/tenders`,
    );
    due.set(o.id, t.body.dueCents);
  }
  const payments = await db
    .selectFrom('payments')
    .select([
      'id',
      'order_id',
      'tender_type',
      'amount_cents',
      'tendered_cents',
      'change_cents',
      'tip_cents',
      'shift_id',
      'reverses_payment_id',
    ])
    .where('location_id', '=', loc)
    .execute();
  const journal = await sql<{ transactions: string; unbalanced: string; total: string }>`
    SELECT (SELECT count(*) FROM journal_transactions WHERE location_id = ${loc})::text AS transactions,
      (SELECT count(*) FROM (SELECT transaction_id FROM journal_postings WHERE location_id = ${loc}
        GROUP BY transaction_id HAVING sum(delta_cents) <> 0) x)::text AS unbalanced,
      (SELECT coalesce(sum(delta_cents), 0) FROM journal_postings WHERE location_id = ${loc})::text AS total`.execute(
    db,
  );
  const tickets = await db
    .selectFrom('production_tickets as t')
    .innerJoin('kitchen_stations as s', 's.id', 't.station_id')
    .select(['t.id', 't.order_id', 't.station_id', 't.purpose', 't.kind', 's.mode'])
    .where('t.location_id', '=', loc)
    .execute();
  // Owner's note 4: whether this shop prints a cancel's tickets (off unless turned on).
  const cancelTickets = await sql<{ on: boolean }>`
    SELECT coalesce((settings->>'cancelTickets')::boolean, false) AS on
    FROM locations WHERE id = ${loc}`.execute(db);
  const jobs = await db
    .selectFrom('print_jobs')
    .select(['id', 'ticket_id', 'status', 'checked_outcome', 'reprint_of'])
    .where('location_id', '=', loc)
    .execute();
  const fired = await db
    .selectFrom('order_events')
    .select('order_id')
    .distinct()
    .where('location_id', '=', loc)
    .where('type', '=', 'OrderFired')
    .execute();
  // Q-78: an order of drinks, salads and sides only has nothing for the kitchen to make and
  // gets no ticket. Worked out here from the menu, not asked of the hub: a line is kitchen
  // food unless its category is Drinks or says kitchen station "none".
  const kitchenOrders = await sql<{ order_id: string }>`
    SELECT DISTINCT l.order_id
    FROM order_lines l
    JOIN orders o ON o.id = l.order_id
    JOIN menu_versions v ON v.id = o.menu_version_id
    JOIN LATERAL jsonb_array_elements(v.document->'items') i ON i->>'id' = l.menu_item_id
    JOIN LATERAL jsonb_array_elements(v.document->'categories') c ON c->>'id' = i->>'categoryId'
    WHERE o.location_id = ${loc}
      AND c->>'id' <> 'drinks'
      AND lower(btrim(coalesce(c->>'kitchenStation', ''))) <> 'none'`.execute(db);
  const dupes = await db
    .selectFrom('orders')
    .select(['business_date', 'display_number'])
    .where('location_id', '=', loc)
    .where('display_number', 'is not', null)
    .groupBy(['business_date', 'display_number'])
    .having((eb) => eb.fn.countAll(), '>', 1)
    .execute();
  const shifts = [];
  for (const d of ctx.sessions.drivers) {
    const view = await api.call<{
      cash: {
        status: string;
        projection: { cashBalanceCents: number };
        settlement: { varianceCents: number } | null;
      };
    }>(ctx.sessions.office, 'GET', `/cash/shifts/${d.shiftId}`);
    const row = await db
      .selectFrom('driver_shifts')
      .select('status')
      .where('id', '=', d.shiftId)
      .executeTakeFirst();
    shifts.push({
      shiftId: d.shiftId,
      status: row?.status ?? 'MISSING',
      settled: view.body.cash.status === 'SETTLED',
      cashBalanceCents: view.body.cash.projection.cashBalanceCents,
      varianceCents: view.body.cash.settlement?.varianceCents ?? null,
    });
  }
  const r = review.readiness;
  return {
    businessDate: review.report.businessDate,
    periodEnd: review.report.periodEnd,
    close: review.report.totals,
    noSaleCount: review.report.noSaleCount,
    ready: r['ready'] === true,
    readiness: `open orders ${String(r['openOrders'])}, pending payments ${String(r['pendingPayments'])}, unsettled drivers ${String(r['unsettledDrivers'])}`,
    closed,
    orders: orders.map((o) => ({
      id: o.id,
      businessDate: o.business_date,
      fulfillmentStatus: o.fulfillment_status,
      paymentStatus: o.payment_status,
      type: o.fulfillment_type,
      scheduledAt: o.scheduled_at === null ? null : o.scheduled_at.toISOString(),
      displayNumber: o.display_number,
      priced: o.total_cents !== null,
      subtotalCents: o.subtotal_cents ?? 0,
      discountCents: o.discount_cents ?? 0,
      taxCents: o.tax_cents ?? 0,
      feeCents: o.fee_cents ?? 0,
      totalCents: o.total_cents ?? 0,
      dueCents: due.get(o.id) ?? 0,
    })),
    payments: payments.map((p) => ({
      id: p.id,
      orderId: p.order_id,
      tenderType: p.tender_type,
      amountCents: p.amount_cents,
      tenderedCents: p.tendered_cents,
      changeCents: p.change_cents,
      tipCents: p.tip_cents,
      shiftId: p.shift_id,
      reversesPaymentId: p.reverses_payment_id,
    })),
    journal: {
      transactions: Number(journal.rows[0]?.transactions ?? 0),
      unbalanced: Number(journal.rows[0]?.unbalanced ?? 0),
      totalCents: Number(journal.rows[0]?.total ?? 0),
    },
    tickets: tickets.map((t) => ({
      ticketId: t.id,
      orderId: t.order_id,
      stationId: t.station_id,
      purpose: t.purpose,
      kind: t.kind,
      stationMode: t.mode,
      jobs: jobs
        .filter((j) => j.ticket_id === t.id)
        .map((j) => ({
          id: j.id,
          status: j.status,
          checkedOutcome: j.checked_outcome,
          reprintOf: j.reprint_of,
        })),
    })),
    cancelTicketsPrint: cancelTickets.rows[0]?.on === true,
    firedOrderIds: fired.map((f) => f.order_id),
    kitchenOrderIds: kitchenOrders.rows.map((k) => k.order_id),
    stationsPerFire: 2,
    duplicateNumbers: dupes.length,
    shifts,
    webResults: ctx.online.results.map((x) => ({
      id: x.id,
      outcome: x.result.outcome,
      ...(x.result.totalCents === undefined ? {} : { totalCents: x.result.totalCents }),
    })),
  };
}

async function main(): Promise<number> {
  await mkdir(LOGS, { recursive: true });
  const seed = Number(arg('seed') ?? '20261115');
  const minutes = Number(arg('minutes') ?? '90');
  const realMinutes = Number(arg('real-minutes') ?? '6');
  const orderCount = Number(arg('orders') ?? '250');
  if (!Number.isInteger(seed)) throw new Error('--seed must be a whole number');
  // Support S0 traffic beside the rush (support-traffic.ts); absent: the rush as before.
  const supportMode = parseSupportMode(process.argv);
  if (supportMode !== undefined) console.info(`[load] support traffic: ${supportMode}`);
  console.info(`[load] seed ${String(seed)} (replay with --seed ${String(seed)})`);
  const plan = makePlan(seed, { orders: orderCount, minutes });
  const counts = planCounts(plan);
  console.info(`[load] plan: ${JSON.stringify(counts)}`);

  const factor = minutes / realMinutes;
  const wallStart = Date.now();
  const rushStartMs = nextFriday(wallStart, RUSH_START_TIME, ZONE, 3 * 3_600_000);
  const clock = new SimClock({
    baseMs: rushStartMs - 60 * 60_000,
    realBaseMs: wallStart,
    factor,
    offsetMs: 0,
  });
  console.info(
    `[load] shop clock: ${new Date(rushStartMs).toISOString()} (Friday 15:30 ${ZONE}), ${factor.toFixed(1)}x`,
  );

  const shop = await seedShop(clock);
  console.info(`[load] database ${new URL(shop.url).pathname.slice(1)} seeded`);
  const onlineKey = `load-${randomUUID()}-${randomUUID()}`; // secret-scan: allow (fake service key, loopback only)
  const online = new FakeOrderingService(onlineKey);
  await online.start();
  const printer = new FakePrinter();
  await printer.load();
  const port = await freePort();
  const hub = new Hub({
    port,
    databaseUrl: shop.url,
    location: 'loc_load',
    onlineUrl: `http://127.0.0.1:${String(online.port)}`,
    onlineKey,
    clock,
  });
  const db = createDb({
    connectionString: shop.url,
    max: 4,
    applicationName: 'cassidys-load-runner',
  });
  const rec = new Recorder();
  const api = new Api(() => hub.url, rec);
  let printService: Awaited<ReturnType<typeof startPrintService>> | undefined;
  let ws: WebSocket | undefined;
  try {
    console.info(`[load] starting the hub on port ${String(port)}`);
    await hub.start();
    printService = await startPrintService({ db, clock, locationId: shop.locationId, printer });

    const dev = (name: DeviceName) => shop.devices[name];
    const sign = (d: DeviceName, p: Person) => signIn(api, dev(d), p, shop.employees[p]);
    const office = await sign('OFFICE', 'manager');
    const sessions: Sessions = {
      T1: await sign('T1', 'cashier1'),
      T2: await sign('T2', 'cashier2'),
      T3: await sign('T3', 'cashier3'),
      office,
      kds: await sign('KDS', 'cook'),
      drivers: [],
    };
    const watch = await sign('WATCH', 'owner');

    // The office and T1 have a cash drawer on the make-line printer (a no-sale opens it).
    await api.call(office, 'PUT', '/register/drawer', { body: { printerId: shop.printerId } });
    const managerOnT1 = await sign('T1', 'manager');
    await api.call(managerOnT1, 'PUT', '/register/drawer', { body: { printerId: shop.printerId } });
    // The drivers' drawer, its opening cash, and three drivers clocked in with their banks.
    const drawerId = randomUUID();
    const ledger = new Ledger();
    ledger.drawerOpeningCents = 20_000;
    await api.call(office, 'POST', '/cash/commands', {
      body: {
        type: 'CREATE_DRAWER',
        drawerId,
        name: 'Driver drawer',
        openingCents: ledger.drawerOpeningCents,
      },
    });
    const driverPeople: [DeviceName, Person, number][] = [
      ['PHONE1', 'driver1', 2000],
      ['PHONE2', 'driver2', 2500],
      ['PHONE3', 'driver3', 3000],
    ];
    for (const [device, person, bankCents] of driverPeople) {
      const session = await sign(device, person);
      const shiftId = randomUUID();
      await api.call(session, 'POST', '/driver-shifts/commands', {
        body: { type: 'OPEN', shiftId, employeeId: shop.employees[person], bankCents },
      });
      await api.call(office, 'POST', '/cash/commands', {
        body: {
          type: 'ISSUE_BANK',
          shiftId,
          expectedVersion: 0,
          drawerId,
          amountCents: bankCents,
          reason: 'Starting bank',
        },
      });
      // Q-82: a driver leaves only clocked in (and with the bank above): punch in on the phone.
      await api.call(undefined, 'POST', '/time-clock/punch', {
        headers: { 'x-device-token': dev(device) },
        body: { pin: PEOPLE[person].pin, action: 'CLOCK_IN' },
      });
      ledger.banks.push({ shiftId, amountCents: bankCents });
      sessions.drivers.push({ session, shiftId, bankCents });
    }
    const customers = await makeCustomers(api, sessions.T1, 100);
    // Every kind of line the plan rings must price on its own (a setup check, not a result).
    for (const kind of Object.keys(LINE_TEMPLATES) as LineKind[]) {
      const q = await api.call<{ ok: boolean; errors?: unknown }>(
        sessions.T1,
        'POST',
        '/orders/quote',
        {
          body: {
            cart: { lines: [line(kind, 'x')], couponCodes: [] },
            context: {
              at: new Date(rushStartMs).toISOString(),
              channel: 'COUNTER',
              fulfillmentType: 'PICKUP',
            },
          },
        },
      );
      if (!q.body.ok)
        throw new Error(`Setup: ${kind} does not price: ${JSON.stringify(q.body.errors)}`);
    }
    const lunch = await api.call<{ ok: boolean; errors?: unknown }>(
      sessions.T1,
      'POST',
      '/orders/quote',
      {
        body: {
          cart: { lines: lunchLines('check'), couponCodes: [] },
          context: {
            at: new Date(rushStartMs + 60_000).toISOString(),
            channel: 'COUNTER',
            fulfillmentType: 'PICKUP',
          },
        },
      },
    );
    if (!lunch.body.ok)
      throw new Error(
        `Setup: the lunch special does not price: ${JSON.stringify(lunch.body.errors)}`,
      );
    if (rec.unexpected.length) throw new Error(`Setup failed: ${rec.unexpected.join('; ')}`);
    const health = await api.call<{ location: { id: string } }>(undefined, 'GET', '/health');
    const topic = `orders.${health.body.location.id}`;

    // The rush starts at 15:30 shop time.
    if (clock.nowMs() > rushStartMs)
      throw new Error('Setup took longer than the shop hour before the rush');
    clock.jump(rushStartMs - clock.nowMs());
    await hub.syncClock();
    const setupProblems = rec.unexpected.length;
    rec.samples = {};
    rec.requests = 0;
    rec.replayed = 0;
    rec.unanswered = 0;
    rec.unansweredWrites = 0;
    ws = await listen(api, hub, watch, topic, ledger, rec);

    let peakOutbox = 0;
    const sampling = { on: true };
    const sampler = (async () => {
      while (sampling.on) {
        try {
          const row = await sql<{ n: string }>`SELECT count(*)::text AS n FROM outbox_events
            WHERE published_at IS NULL AND dead_at IS NULL`.execute(db);
          peakOutbox = Math.max(peakOutbox, Number(row.rows[0]?.n ?? 0));
        } catch {
          // the database is busy; the next sample counts
        }
        await sleep(500);
      }
    })();

    const ctx: RushContext = {
      api,
      clock,
      hub,
      printer,
      online,
      plan,
      sessions,
      customers,
      ledger,
      startMs: rushStartMs,
      managerPin: PEOPLE.manager.pin,
      aiKey: shop.aiKey,
      soldOut: false,
      ordersDone: false,
      log: (text) => {
        console.info(`[load] ${text}`);
      },
      onRestart: async () => {
        await hub.syncClock();
        ws?.close();
        ws = await listen(api, hub, watch, topic, ledger, rec);
      },
    };
    const support =
      supportMode === undefined
        ? undefined
        : new SupportTraffic({
            mode: supportMode,
            hubUrl: () => hub.url,
            clock,
            seed,
            startMs: rushStartMs,
            minutes,
            tokens: shop.devices,
          });
    support?.start();
    const rushWallStart = Date.now();
    console.info(
      `[load] rush: ${String(plan.orders.length)} orders over ${String(minutes)} shop minutes from 3 terminals`,
    );
    const actors = [
      kitchen(ctx, shop.kdsStationId),
      ...sessions.drivers.map((_, i) => driver(ctx, i, seed * 31 + i)),
      counterBoards(ctx),
    ];
    const faultRun = faults(ctx);
    let finished = 0;
    const flows = plan.orders.map(async (o) => {
      try {
        if (o.source === 'WEB') await webOrder(ctx, o);
        else if (o.source === 'AI') await aiOrder(ctx, o);
        else await staffOrder(ctx, o);
      } catch (error) {
        ledger.problems.push(
          `order script ${String(o.n)} threw: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      finished += 1;
      if (finished % 50 === 0) console.info(`[load] ${String(finished)} order flows finished`);
    });
    await Promise.all(flows);
    await faultRun;
    ctx.ordersDone = true;
    await Promise.all(actors);
    const rushSeconds = (Date.now() - rushWallStart) / 1000;
    await support?.stop();
    console.info(`[load] every order flow finished after ${rushSeconds.toFixed(0)} s`);

    // Closing: the last tickets, the drivers' cash, then the day.
    await retryFailedPrints(ctx);
    await checkUnknownPrints(ctx);
    for (let i = 0; i < 120; i++) {
      const pending = await db
        .selectFrom('print_jobs')
        .select('id')
        .where('location_id', '=', shop.locationId)
        .where('status', 'in', ['QUEUED', 'SENDING'])
        .execute();
      if (pending.length === 0) break;
      await sleep(500);
    }
    for (const d of sessions.drivers) {
      const view = async () =>
        (
          await api.call<{ cash: { version: number; projection: { cashBalanceCents: number } } }>(
            office,
            'GET',
            `/cash/shifts/${d.shiftId}`,
          )
        ).body.cash;
      let cash = await view();
      if (cash.projection.cashBalanceCents > 0) {
        const amountCents = cash.projection.cashBalanceCents;
        const res = await api.call(office, 'POST', '/cash/commands', {
          body: {
            type: 'HAND_IN',
            shiftId: d.shiftId,
            expectedVersion: cash.version,
            drawerId,
            amountCents,
            reason: 'End of shift count',
          },
        });
        if (res.status >= 200 && res.status < 300)
          ledger.handIns.push({ shiftId: d.shiftId, amountCents });
        cash = await view();
      }
      await api.call(office, 'POST', '/cash/commands', {
        body: {
          type: 'SETTLE',
          shiftId: d.shiftId,
          expectedVersion: cash.version,
          expectedBalanceCents: 0,
          receiptsReceived: true,
          allCashReceived: true,
        },
      });
      const shift = await api.call<{ version: number }>(
        d.session,
        'GET',
        `/driver-shifts/${d.shiftId}`,
      );
      await api.call(d.session, 'POST', '/driver-shifts/commands', {
        body: { type: 'CLOSE', shiftId: d.shiftId, expectedVersion: shift.body.version },
      });
    }

    const review = await api.call<{
      report: {
        businessDate: string;
        periodEnd: string;
        totals: HubFacts['close'];
        noSaleCount: number;
      };
      readiness: Record<string, unknown>;
      reviewToken: string;
    }>(office, 'GET', '/business-days/review');
    const closeKey = randomUUID();
    const closeBody = {
      businessDate: review.body.report.businessDate,
      reviewToken: review.body.reviewToken,
    };
    const first = await api.call<{ id: string }>(office, 'POST', '/business-days/close', {
      body: closeBody,
      key: closeKey,
      expect: [201],
    });
    const replay = await api.call<{ id: string }>(office, 'POST', '/business-days/close', {
      body: closeBody,
      key: closeKey,
      expect: [201],
    });
    const again = await api.call(office, 'POST', '/business-days/close', {
      body: closeBody,
      expect: [409],
    });
    const hubMemory = await hub.memory();
    // Print dispatch as on 2026-11-09 (job queued to printer has it), for jobs that printed on
    // the first try; stamped on the shop clock, so divided by its factor back to wall time. A
    // ticket made while the printer was off is timed from its coming back (R-129, printSamples).
    const printed = await db
      .selectFrom('print_jobs')
      .select(['created_at', 'sent_at'])
      .where('location_id', '=', shop.locationId)
      .where('status', '=', 'SENT')
      .where('attempts', '=', 1)
      .where('reprint_of', 'is', null)
      .execute();
    const printTimes = printSamples(
      printed.flatMap((j) =>
        j.sent_at === null ? [] : [{ createdAt: j.created_at, sentAt: j.sent_at }],
      ),
      ledger.print.outages,
      factor,
    );
    rec.samples['print'] = printTimes.dispatch;
    rec.samples['printHeld'] = printTimes.held;
    const facts = await collectFacts(db, api, ctx, shop, review.body, {
      status: first.status,
      replaySame: replay.status === 201 && replay.body.id === first.body.id,
      againCode: again.body.error?.code ?? String(again.status),
    });
    sampling.on = false;
    await sampler;

    const runner: RunnerFacts = {
      orders: [...ledger.orders].map(([id, o]) => ({
        id,
        expect: o.expect,
        done: o.done,
        source: o.script.source,
      })),
      tenders: ledger.tenders,
      undos: ledger.undos,
      corrections: ledger.corrections,
      refunds: ledger.refunds,
      driverCash: ledger.driverCash,
      banks: ledger.banks,
      handIns: ledger.handIns,
      drawerOpeningCents: ledger.drawerOpeningCents,
      noSales: ledger.noSales,
      duplicates: ledger.duplicates,
      conflicts: ledger.conflicts,
      web: ledger.web,
      printer: {
        accepted: printer.accepted,
        maybePrinted: printer.maybePrinted,
        refused: printer.refused,
      },
      faults: {
        hubStarts: hub.starts,
        printerChecked: ledger.print.checked,
        soldOutAtSend: ledger.refusals.soldOutAtSend,
        soldOutAtOrder: ledger.refusals.soldOutAtOrder,
        outsideArea: ledger.refusals.outsideArea,
        outsideSubmitRefused: ledger.refusals.outsideSubmitRefused,
        expectedSoldOutAtSend: SPECIAL_COUNTS.SOLD_OUT_AT_SEND ?? 0,
        expectedSoldOutAtOrder: SPECIAL_COUNTS.SOLD_OUT_AT_ORDER ?? 0,
        expectedOutside: SPECIAL_COUNTS.OUTSIDE_AREA ?? 0,
        onlineDropped: online.dropped,
        heldWrites: rec.unansweredWrites,
        expectedHeldOrders: SPECIAL_COUNTS.DURING_RESTART ?? 0,
      },
      unexpected: rec.unexpected,
      problems: ledger.problems,
    };
    const checks = checkBooks(facts, runner);
    checks.push({
      name: `Tickets made while the printer was off reach it within ${String(HELD_PRINT_LIMIT_MS / 1000)} s (shop) of its coming back`,
      pass: ledger.print.outages.length > 0 && printTimes.late.length === 0,
      detail:
        printTimes.late.length > 0
          ? `${String(printTimes.late.length)}: ${printTimes.late.slice(0, 10).join('; ')}`
          : `${String(printTimes.held.length)} held over ${String(ledger.print.outages.length)} outage(s)`,
    });
    const rows = measureRows(rec.samples);
    const perfPass = rows.every((r) => r.pass !== false);
    let supportSummary: ReturnType<typeof summarize> | undefined;
    const supportResult: typeof checks = [];
    if (support !== undefined && supportMode !== undefined) {
      supportSummary = summarize(support, supportMode, await supportFacts(db, shop.locationId));
      supportResult.push(...supportChecks(supportSummary, support));
      if (supportMode !== 'off') {
        const file =
          arg('support-baseline') ?? join(LOGS, `load-report-support-off-${String(seed)}.json`);
        const baseline = await readFile(file, 'utf8')
          .then((t) => (JSON.parse(t) as { performance: MeasureRow[] }).performance)
          .catch(() => undefined);
        console.info(`[load] support baseline: ${baseline === undefined ? 'none' : file}`);
        supportResult.push(...marginChecks(rows, baseline));
      }
    }
    const pass =
      checks.every((c) => c.pass) &&
      perfPass &&
      setupProblems === 0 &&
      supportResult.every((c) => c.pass);

    const outcome = outcomeCounts(facts, ledger);
    const cpu = cpus()[0]?.model.trim() ?? 'unknown CPU';
    const machine = { cpu, threads: cpus().length, ramGb: Math.round(totalmem() / 1024 ** 3) };
    const summary = {
      seed,
      pass,
      when: new Date().toISOString(),
      machine,
      shopDay: facts.businessDate,
      factor,
      rushSeconds,
      plan: counts,
      outcome,
      checks,
      performance: rows,
      peakOutbox,
      replayedCommands: rec.replayed,
      unansweredCommands: rec.unanswered,
      unansweredWrites: rec.unansweredWrites,
      requests: rec.requests,
      hubMemory,
      restartWallSeconds: (ledger.restartedAtReal - ledger.crashAtReal) / 1000,
      close: facts.close,
      unexpected: rec.unexpected,
      problems: ledger.problems,
      ...(supportSummary === undefined
        ? {}
        : { support: { ...supportSummary, checks: supportResult } }),
    };
    if (supportMode !== undefined)
      await writeFile(
        join(LOGS, `load-report-support-${supportMode}-${String(seed)}.json`),
        JSON.stringify(summary, null, 2),
      );
    await writeFile(
      join(LOGS, `load-report-${String(seed)}.json`),
      JSON.stringify(summary, null, 2),
    );
    await writeFile(join(LOGS, 'load-report.json'), JSON.stringify(summary, null, 2));
    console.info(
      `[load] ${pass ? 'PASS' : 'FAIL'} seed ${String(seed)}: ${String(facts.orders.length)} orders on the hub`,
    );
    for (const c of checks) console.info(`    ${c.pass ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`);
    for (const line of measureTable(rows)) console.info(`    ${line}`);
    console.info(
      `    peak outbox ${String(peakOutbox)}, replayed ${String(rec.replayed)}, hub rss ${String(Math.round((hubMemory?.rss ?? 0) / 1024 ** 2))} MB, rush ${rushSeconds.toFixed(0)} s`,
    );
    console.info(`    outcome ${JSON.stringify(outcome)}`);
    for (const c of supportResult)
      console.info(`    ${c.pass ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`);
    if (supportSummary !== undefined)
      for (const line of supportLines(supportSummary)) console.info(`    ${line}`);
    return pass ? 0 : 1;
  } finally {
    ws?.close();
    await printService?.stop();
    await hub.stop();
    await online.stop();
    await db.destroy();
  }
}

/** What happened, counted from the hub's records (compared between replays of one seed). */
function outcomeCounts(h: HubFacts, ledger: Ledger): Record<string, number> {
  const c: Record<string, number> = {};
  const add = (k: string, n = 1) => {
    c[k] = (c[k] ?? 0) + n;
  };
  for (const o of h.orders) add(`${o.type} ${o.fulfillmentStatus}`);
  for (const p of h.payments)
    add(
      `payment rows ${p.tenderType}${p.reversesPaymentId ? ' undo' : ''}${p.shiftId ? ' driver' : ''}`,
    );
  add('undos', ledger.undos.length);
  add('corrections', ledger.corrections.length);
  add('refunds', ledger.refunds.length);
  add('no sales', ledger.noSales);
  add('runs started', ledger.delivery.started);
  add('deliveries', ledger.delivery.delivered);
  add('failed deliveries', ledger.delivery.failed);
  add('runs returned', ledger.delivery.returned);
  add('driver cash captures', ledger.delivery.cashCaptures);
  add('kitchen bumps', ledger.kitchen.bumps);
  add('kitchen recalls', ledger.kitchen.recalls);
  add('kitchen readies', ledger.kitchen.readies);
  add('prints retried', ledger.print.retried);
  add('prints checked', ledger.print.checked);
  add('paper tickets', h.tickets.filter((t) => t.stationMode === 'PAPER').length);
  add('screen tickets', h.tickets.filter((t) => t.stationMode === 'KDS').length);
  add('duplicates sent', ledger.duplicates.length);
  add('conflicts told', ledger.conflicts.told);
  for (const [k, n] of Object.entries(ledger.overrides)) add(`manager PIN ${k}`, n);
  return c;
}

let exitCode = 1;
main()
  .then((code) => {
    exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(
      `[load] ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    exitCode = 1;
  })
  .finally(() => {
    process.exit(exitCode);
  });

export type { Check };
