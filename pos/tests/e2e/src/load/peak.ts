/**
 * The 5x peak (BLUEPRINT §15.3): 12 terminals ringing orders at five times the §15.4 Friday
 * rate (750 orders an hour), with every terminal sending at the same moment every two
 * minutes. Against a real hub over HTTP and WebSocket, with the real print service and a fake
 * TCP kitchen printer, on its own throwaway database and a free port: never the dev hub or
 * the dev database.
 *
 *   pnpm --filter @cassidys/test-e2e load:peak            (TEST_DATABASE_URL must be set)
 *   pnpm --filter @cassidys/test-e2e load:peak -- --minutes 2 --terminals 12 --seed 20261109
 *
 * This is the first phase of the 2026-11-09 load test, kept when `run.ts` became the full
 * Friday rush (2026-11-15, three terminals with payments, delivery and faults). Each order is
 * priced twice (as the pizza builder does), created for a customer on file (Q-67), submitted
 * and sent to the kitchen. A thirteenth terminal listens on the WebSocket to time the update
 * another terminal sees. Afterwards the hub's database is checked: every order there, no
 * number used twice, every kitchen ticket printed exactly once.
 * Writes logs/load-peak-report.json; docs/audits/LOAD_TEST_REPORT.md is written from it by hand.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { integrityProblems, verdicts, type Metric, type PhaseResult } from './stats';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const LOGS = join(ROOT, 'logs');
let HUB_PORT = 0;
let HUB = '';
const DB_NAME = 'cassidys_e2e_peak';
const LOCATION = 'loc_load';
const CASHIER_PIN = '2345';
const OWNER_PIN = '1234';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

function databaseUrl(): string {
  const base = testDatabaseBaseUrl();
  if (base === undefined) throw new Error('Set TEST_DATABASE_URL (see docs/runbooks/dev-setup.md)');
  const host = new URL(base).hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host))
    throw new Error(`The load test runs only against a local database, not ${host}`);
  return base;
}

/** No Stripe keys and no dev database for the processes we start. */
function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!/STRIPE|DATABASE_URL|^PORT$|^HOST$|LOCATION_ID|MONITOR_/i.test(k)) env[k] = v;
  return { ...env, ...extra };
}

const children: ChildProcess[] = [];
let stopping = false;
function start(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  const keep = (chunk: Buffer) => {
    tail = (tail + chunk.toString()).slice(-4000);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.on('exit', (code) => {
    if (code !== null && code !== 0 && !stopping)
      console.error(`[peak] ${name} exited with ${String(code)}:\n${tail}`);
  });
  children.push(child);
  return child;
}
function stopAll(): void {
  stopping = true;
  for (const child of children) {
    if (child.pid === undefined || child.exitCode !== null) continue;
    if (process.platform === 'win32')
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGTERM');
  }
}

async function waitFor(url: string, child: ChildProcess, ms = 90_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error('The hub stopped before it was ready');
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`The hub did not start at ${url}`);
}

/** A fake kitchen printer: accepts ESC/POS over TCP and counts complete tickets. */
async function fakePrinter(): Promise<{ server: Server; port: number; received: () => number }> {
  let received = 0;
  const server = createServer((socket) => {
    socket.on('data', () => undefined);
    socket.on('end', () => {
      received += 1;
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', () => {
      done();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no printer port');
  return { server, port: address.port, received: () => received };
}

/** A port nothing is listening on, for this run's hub. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', () => {
      done();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no free port');
  await new Promise<void>((done) => {
    server.close(() => {
      done();
    });
  });
  return address.port;
}

interface Customer {
  customerId: string;
  customerVersion: number;
}

async function prepareDatabase(printerPort: number): Promise<{ url: string; pairingCode: string }> {
  const url = await ensureTestDatabase(databaseUrl(), DB_NAME);
  const db = createDb({ connectionString: url, max: 1 });
  try {
    await resetAndMigrate(db);
  } finally {
    await db.destroy();
  }
  const seed = spawnSync(process.execPath, ['--import', 'tsx', 'seed/dev.ts'], {
    cwd: join(ROOT, 'packages', 'database'),
    env: cleanEnv({ DATABASE_URL: url, LOCATION_ID: LOCATION, NODE_ENV: 'development' }),
    encoding: 'utf8',
  });
  const code = /device pairing code (\d{6})/.exec(seed.stdout)?.[1];
  if (seed.status !== 0 || code === undefined)
    throw new Error(`Seeding failed:\n${seed.stdout}\n${seed.stderr}`);
  // One paper kitchen station on the fake printer, every item routed to it.
  const setup = createDb({ connectionString: url, max: 1 });
  try {
    const loc = await setup
      .selectFrom('locations')
      .select('id')
      .where('slug', '=', LOCATION)
      .executeTakeFirstOrThrow();
    await setup.deleteFrom('routing_rules').where('location_id', '=', loc.id).execute();
    await setup
      .updateTable('kitchen_stations')
      .set({ enabled: false })
      .where('location_id', '=', loc.id)
      .execute();
    const printer = randomUUID(),
      station = randomUUID();
    await setup
      .insertInto('printers')
      .values({
        id: printer,
        location_id: loc.id,
        name: 'Load test printer',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        port: printerPort,
        enabled: true,
      })
      .execute();
    await setup
      .insertInto('kitchen_stations')
      .values({
        id: station,
        location_id: loc.id,
        name: 'Load make line',
        mode: 'PAPER',
        enabled: true,
        primary_printer_id: printer,
        backup_printer_id: null,
      })
      .execute();
    await setup
      .insertInto('routing_rules')
      .values({
        id: randomUUID(),
        location_id: loc.id,
        station_id: station,
        target_type: 'ALL',
        target_id: null,
      })
      .execute();
  } finally {
    await setup.destroy();
  }
  return { url, pairingCode: code };
}

/** Seeded random numbers, so a run can be repeated. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Terminal {
  name: string;
  deviceToken: string;
  bearer: string;
}

class Recorder {
  samples: Partial<Record<Metric, number[]>> = {};
  failed = 0;
  add(metric: Metric, ms: number): void {
    (this.samples[metric] ??= []).push(ms);
  }
}

// Each caller names the answer's shape it expects (a typed fetch, not a real generic).
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
async function call<T>(
  rec: Recorder | undefined,
  metric: Metric | undefined,
  method: string,
  path: string,
  init: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: T; started: number }> {
  const started = performance.now();
  const res = await fetch(`${HUB}${path}`, {
    method,
    headers: {
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const body = (await res.json().catch(() => ({}))) as T;
  if (rec !== undefined && metric !== undefined) rec.add(metric, performance.now() - started);
  if (rec !== undefined && !res.ok) rec.failed += 1;
  return { status: res.status, body, started };
}

async function pair(code: string, name: string): Promise<string> {
  const reg = await call<{ deviceToken: string }>(
    undefined,
    undefined,
    'POST',
    '/v1/devices/register',
    {
      body: { pairingCode: code, name },
    },
  );
  if (reg.status !== 201) throw new Error(`Pairing ${name} failed (${String(reg.status)})`);
  return reg.body.deviceToken;
}
async function signIn(deviceToken: string, pin: string): Promise<string> {
  const res = await call<{ token: string }>(undefined, undefined, 'POST', '/v1/auth/pin', {
    headers: { 'x-device-token': deviceToken },
    body: { pin },
  });
  if (res.status !== 201) throw new Error(`Sign-in failed (${String(res.status)})`);
  return res.body.token;
}
const staff = (t: Terminal, key = randomUUID()) => ({
  authorization: `Bearer ${t.bearer}`,
  'x-device-token': t.deviceToken,
  'idempotency-key': key,
});

interface Item {
  itemId: string;
  variantId: string;
}

/** Items that price on their own (no required choice), from the hub's published menu. */
async function menuItems(): Promise<Item[]> {
  const menu = await call<{
    document: { items: { id: string; variants: { id: string }[] }[] };
  }>(undefined, undefined, 'GET', '/v1/menu');
  const items: Item[] = [];
  for (const item of menu.body.document.items) {
    const variant = item.variants[0];
    if (variant === undefined) continue;
    const quote = await call<{ ok?: boolean }>(undefined, undefined, 'POST', '/v1/orders/quote', {
      body: {
        cart: {
          lines: [
            { lineId: 'x', itemId: item.id, variantId: variant.id, quantity: 1, modifiers: [] },
          ],
          couponCodes: [],
        },
        context: { at: new Date().toISOString(), channel: 'COUNTER', fulfillmentType: 'PICKUP' },
      },
    });
    if (quote.status === 200 && quote.body.ok === true)
      items.push({ itemId: item.id, variantId: variant.id });
    if (items.length >= 20) break;
  }
  if (items.length === 0) throw new Error('No menu item prices without a required choice');
  return items;
}

/** One order, the way the POS sends it: price twice, create, submit, send to the kitchen. */
async function placeOrder(
  t: Terminal,
  rec: Recorder,
  items: Item[],
  random: () => number,
  fireStarted: Map<string, number>,
  customer: Customer,
): Promise<string | undefined> {
  const count = 1 + Math.floor(random() * 3);
  const lines = Array.from({ length: count }, (_, i) => {
    const item = items[Math.floor(random() * items.length)] ?? items[0];
    return {
      lineId: `l${String(i)}`,
      itemId: item?.itemId ?? '',
      variantId: item?.variantId ?? '',
      quantity: 1 + Math.floor(random() * 2),
      modifiers: [],
    };
  });
  const cart = { lines, couponCodes: [] };
  await call(rec, 'menu', 'GET', '/v1/menu');
  for (let i = 0; i < 2; i++)
    await call(rec, 'quote', 'POST', '/v1/orders/quote', {
      body: {
        cart,
        context: { at: new Date().toISOString(), channel: 'COUNTER', fulfillmentType: 'PICKUP' },
      },
    });
  const created = await call<{ id: string }>(rec, 'create', 'POST', '/v1/orders', {
    headers: staff(t),
    body: { channel: 'COUNTER', fulfillment: { type: 'PICKUP' }, cart, customer },
  });
  if (created.status !== 201) return undefined;
  const id = created.body.id;
  const submitted = await call<{ revision: number }>(
    rec,
    'submit',
    'POST',
    `/v1/orders/${id}/submit`,
    {
      headers: staff(t),
      body: { expectedRevision: 1 },
    },
  );
  if (submitted.status !== 200) return id;
  const revision = submitted.body.revision;
  fireStarted.set(`${id}/${String(revision + 1)}`, performance.now());
  await call(rec, 'fire', 'POST', `/v1/orders/${id}/fulfillment`, {
    headers: staff(t),
    body: { expectedRevision: revision, action: 'FIRE' },
  });
  return id;
}

/** The listening terminal: times each sent-to-kitchen change as another terminal sees it. */
async function listen(
  t: Terminal,
  topic: string,
  fireStarted: Map<string, number>,
  recorder: () => Recorder,
): Promise<WebSocket> {
  const ticket = await call<{ ticket: string }>(
    undefined,
    undefined,
    'POST',
    '/v1/auth/ws-ticket',
    {
      headers: { 'x-device-token': t.deviceToken },
    },
  );
  const ws = new WebSocket(
    `ws://127.0.0.1:${String(HUB_PORT)}/v1/ws?ticket=${encodeURIComponent(ticket.body.ticket)}`,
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
    const startedAt = fireStarted.get(key);
    if (startedAt === undefined) return;
    fireStarted.delete(key);
    recorder().add('update', performance.now() - startedAt);
  });
  return ws;
}

async function integrity(
  db: Db,
  orderIds: string[],
  failed: number,
): Promise<PhaseResult['integrity']> {
  if (orderIds.length === 0)
    return {
      ordersInDb: 0,
      duplicateNumbers: 0,
      ticketsExpected: 0,
      ticketsPrinted: 0,
      duplicatePrints: 0,
      failedRequests: failed,
    };
  const inDb = await db
    .selectFrom('orders')
    .select(['id', 'fulfillment_status'])
    .where('id', 'in', orderIds)
    .execute();
  const dupes = await db
    .selectFrom('orders')
    .select(['business_date', 'display_number', (eb) => eb.fn.countAll<string>().as('n')])
    .where('display_number', 'is not', null)
    .groupBy(['business_date', 'display_number'])
    .having((eb) => eb.fn.countAll(), '>', 1)
    .execute();
  const jobs = await db
    .selectFrom('print_jobs as j')
    .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
    .select(['t.order_id', 'j.status'])
    .where('t.order_id', 'in', orderIds)
    .where('t.purpose', '=', 'PRODUCTION')
    .execute();
  const sentPerOrder = new Map<string, number>();
  for (const j of jobs)
    if (j.status === 'SENT') sentPerOrder.set(j.order_id, (sentPerOrder.get(j.order_id) ?? 0) + 1);
  return {
    ordersInDb: inDb.length,
    duplicateNumbers: dupes.length,
    ticketsExpected: inDb.filter((o) => o.fulfillment_status === 'IN_PRODUCTION').length,
    ticketsPrinted: [...sentPerOrder.values()].filter((n) => n >= 1).length,
    duplicatePrints: [...sentPerOrder.values()].filter((n) => n > 1).length,
    failedRequests: failed,
  };
}

/** Print dispatch: from the job being queued to the printer having it (SENT), per job. */
async function printTimes(db: Db, orderIds: string[]): Promise<number[]> {
  if (orderIds.length === 0) return [];
  const rows = await db
    .selectFrom('print_jobs as j')
    .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
    .select(['j.created_at', 'j.sent_at'])
    .where('t.order_id', 'in', orderIds)
    .where('j.status', '=', 'SENT')
    .execute();
  return rows.flatMap((r) =>
    r.sent_at === null ? [] : [r.sent_at.getTime() - r.created_at.getTime()],
  );
}

async function waitForPrints(db: Db, orderIds: string[], ms = 60_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const pending = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .select('j.id')
      .where('t.order_id', 'in', orderIds.length ? orderIds : [randomUUID()])
      .where('j.status', 'in', ['QUEUED', 'SENDING'])
      .execute();
    if (pending.length === 0) return;
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function runPhase(input: {
  name: string;
  terminals: Terminal[];
  ordersPerHour: number;
  minutes: number;
  bursts: boolean;
  items: Item[];
  customer: Customer;
  seed: number;
  fireStarted: Map<string, number>;
  setRecorder: (r: Recorder) => void;
}): Promise<{ rec: Recorder; orderIds: string[]; seconds: number }> {
  const rec = new Recorder();
  input.setRecorder(rec);
  const orderIds: string[] = [];
  const t0 = Date.now();
  const end = t0 + input.minutes * 60_000;
  const perTerminalMs = (3600_000 * input.terminals.length) / input.ordersPerHour;
  console.info(
    `[peak] ${input.name}: ${String(input.terminals.length)} terminals, ${String(input.ordersPerHour)} orders an hour, ${String(input.minutes)} min`,
  );
  const loops = input.terminals.map(async (t, i) => {
    const random = rng(input.seed + i);
    // Spread the first orders out so terminals do not start in lockstep.
    await new Promise((r) => setTimeout(r, random() * perTerminalMs));
    while (Date.now() < end) {
      const began = Date.now();
      const id = await placeOrder(t, rec, input.items, random, input.fireStarted, input.customer);
      if (id !== undefined) orderIds.push(id);
      const wait = perTerminalMs * (0.5 + random()) - (Date.now() - began);
      if (wait > 0)
        await new Promise((r) => setTimeout(r, Math.min(wait, Math.max(0, end - Date.now()))));
    }
  });
  // Bursts: every terminal sends at the same moment, every two minutes.
  const burstLoop = (async () => {
    if (!input.bursts) return;
    let n = 0;
    while (Date.now() + 120_000 < end + 1) {
      await new Promise((r) => setTimeout(r, 120_000));
      if (Date.now() >= end) break;
      n += 1;
      const ids = await Promise.all(
        input.terminals.map((t, i) =>
          placeOrder(
            t,
            rec,
            input.items,
            rng(input.seed * 97 + n * 13 + i),
            input.fireStarted,
            input.customer,
          ),
        ),
      );
      for (const id of ids) if (id !== undefined) orderIds.push(id);
    }
  })();
  await Promise.all([...loops, burstLoop]);
  return { rec, orderIds, seconds: (Date.now() - t0) / 1000 };
}

async function main(): Promise<number> {
  await mkdir(LOGS, { recursive: true });
  const minutes = Number(arg('minutes') ?? '10');
  const terminalsWanted = Number(arg('terminals') ?? '12');
  const ordersPerHour = Number(arg('orders-per-hour') ?? '750');
  const seed = Number(arg('seed') ?? '20261109');
  HUB_PORT = await freePort();
  HUB = `http://127.0.0.1:${String(HUB_PORT)}`;

  const printer = await fakePrinter();
  console.info('[peak] preparing the database');
  const { url, pairingCode } = await prepareDatabase(printer.port);
  const db = createDb({ connectionString: url, max: 4 });
  try {
    console.info('[peak] starting the hub and the print service');
    const hub = start(
      'hub',
      ['--import', 'tsx', 'src/server.ts'],
      join(ROOT, 'apps', 'api'),
      cleanEnv({
        DATABASE_URL: url,
        LOCATION_ID: LOCATION,
        HOST: '127.0.0.1',
        PORT: String(HUB_PORT),
        NODE_ENV: 'development',
        LOG_LEVEL: 'warn',
        SESSION_IDLE_SECONDS: '86400',
        SESSION_MAX_SECONDS: '86400',
      }),
    );
    const hardwareDir = join(ROOT, 'services', 'hardware');
    start(
      'print service',
      [join(hardwareDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'src/main.ts'],
      hardwareDir,
      cleanEnv({ DATABASE_URL: url, LOCATION_ID: LOCATION, NODE_ENV: 'development' }),
    );
    await waitFor(`${HUB}/v1/health`, hub);
    const health = await call<{ location: { id: string } }>(
      undefined,
      undefined,
      'GET',
      '/v1/health',
    );
    const topic = `orders.${health.body.location.id}`;

    // Terminal 1 pairs with the seed's code; the owner issues a code for each of the others.
    const firstToken = await pair(pairingCode, 'Load terminal 1');
    const owner: Terminal = {
      name: 'owner',
      deviceToken: firstToken,
      bearer: await signIn(firstToken, OWNER_PIN),
    };
    const tokens = [firstToken];
    for (let i = 2; i <= terminalsWanted + 1; i++) {
      const issued = await call<{ pairingCode: string }>(
        undefined,
        undefined,
        'POST',
        '/v1/devices/pairing-codes',
        {
          headers: { authorization: `Bearer ${owner.bearer}`, 'x-device-token': owner.deviceToken },
        },
      );
      tokens.push(await pair(issued.body.pairingCode, `Load terminal ${String(i)}`));
    }
    const terminals: Terminal[] = [];
    for (const [i, token] of tokens.entries())
      terminals.push({
        name: `T${String(i + 1)}`,
        deviceToken: token,
        bearer: await signIn(token, CASHIER_PIN),
      });
    // Q-67: the hub sends a pickup order only for a customer the shop can call. One on file
    // for every order of the run, made through the hub as a terminal would.
    const made = await call<{ customerId: string; version: number }>(
      undefined,
      undefined,
      'POST',
      '/v1/customers',
      {
        headers: staff(owner),
        body: {
          id: randomUUID(),
          details: {
            name: 'Peak test guest',
            notes: '',
            flags: [],
            phones: [{ id: randomUUID(), label: 'Mobile', number: '+15595550142', primary: true }],
            addresses: [],
          },
        },
      },
    );
    if (made.status !== 201)
      throw new Error(`The test customer was not created (${String(made.status)})`);
    const customer: Customer = {
      customerId: made.body.customerId,
      customerVersion: made.body.version,
    };
    const listener = terminals.pop();
    if (listener === undefined) throw new Error('no listening terminal');
    const items = await menuItems();
    console.info(
      `[peak] ${String(terminals.length)} terminals signed in; ${String(items.length)} menu items in use`,
    );

    const fireStarted = new Map<string, number>();
    let current = new Recorder();
    const ws = await listen(listener, topic, fireStarted, () => current);
    const name = `Peak at 5x (${String(ordersPerHour)} orders an hour, ${String(terminals.length)} terminals, bursts of ${String(terminals.length)})`;
    const run = await runPhase({
      name,
      terminals,
      ordersPerHour,
      minutes,
      bursts: true,
      items,
      customer,
      seed,
      fireStarted,
      setRecorder: (r) => {
        current = r;
      },
    });
    await waitForPrints(db, run.orderIds);
    await new Promise((r) => setTimeout(r, 1000)); // late WebSocket events
    run.rec.samples.print = await printTimes(db, run.orderIds);
    const phase: PhaseResult = {
      name,
      terminals: terminals.length,
      orders: run.orderIds.length,
      seconds: run.seconds,
      samples: run.rec.samples,
      integrity: await integrity(db, run.orderIds, run.rec.failed),
    };
    ws.close();

    const cpu = cpus()[0]?.model.trim() ?? 'unknown CPU';
    const machine = `${cpu}, ${String(cpus().length)} threads, ${String(Math.round(totalmem() / 1024 ** 3))} GB`;
    const problems = integrityProblems(phase);
    const rows = verdicts(phase);
    const pass = rows.every((r) => r.pass) && problems.length === 0;
    await writeFile(
      join(LOGS, 'load-peak-report.json'),
      JSON.stringify(
        {
          when: new Date().toISOString(),
          machine,
          seed,
          pass,
          printerReceived: printer.received(),
          phase,
          rows,
          problems,
        },
        null,
        2,
      ),
    );
    console.info(
      `[peak] ${pass ? 'PASS' : 'FAIL'} ${name}: ${String(phase.orders)} orders in ${String(Math.round(phase.seconds))} s on ${machine}`,
    );
    for (const r of rows)
      console.info(
        `    ${r.pass ? 'ok  ' : 'FAIL'} ${r.label}: p50 ${String(Math.round(r.p50 ?? 0))} ms, p95 ${String(Math.round(r.p95 ?? 0))} ms, max ${String(Math.round(r.max ?? 0))} ms (target p95 < ${String(r.target)}), n=${String(r.n)}`,
      );
    console.info(`    integrity: ${JSON.stringify(phase.integrity)}`);
    for (const p of problems) console.info(`    FAIL ${p}`);
    return pass ? 0 : 1;
  } finally {
    stopAll();
    await db.destroy();
    printer.server.close();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(`[peak] ${error instanceof Error ? error.message : String(error)}`);
    stopAll();
    process.exitCode = 1;
  });
