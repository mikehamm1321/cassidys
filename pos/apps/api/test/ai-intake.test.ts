import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { AiOrderForHub, AiRelayResult, OrderSnapshot } from '@cassidys/contracts';
import { fakeClock } from '@cassidys/testing';
import { ApiError } from '../src/errors';
import {
  AiRelayIntake,
  refusalFor,
  type AiClaim,
  type AiRelayClient,
  type AiResultTaken,
  type AiRelayHub,
  type AiRelayLog,
} from '../src/online/ai-intake';
import { httpAiRelayClient } from '../src/online/client';
import { AI_RELAY_ACTOR, aiAnswer, type AiCreated } from '../src/orders/ai-create';

/**
 * M7-T13 without a database: the loop's waits and back-off on a fake clock, the lease, what
 * each failure is answered with, and the HTTP client's paths, statuses and timers.
 */

const ORDER: AiOrderForHub = {
  id: '0192f1a2-0000-7000-8000-000000000001',
  externalOrderId: 'call-1',
  receivedAt: '2026-11-11T19:00:00.000Z',
  caller: { name: 'Dana' },
  fulfillment: { type: 'PICKUP' },
  cart: {
    lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] }],
    declinedComplimentary: [],
  },
  menuVersionId: '0192f1a2-0000-7000-8000-0000000000aa',
  quotedTotalCents: 1_000,
};

const snapshot = (over: Partial<OrderSnapshot> = {}): OrderSnapshot =>
  ({
    id: ORDER.id,
    locationId: 'loc',
    revision: 1,
    channel: 'AI_PHONE',
    fulfillment: { type: 'PICKUP', note: 'AI phone order for Dana' },
    fulfillmentStatus: 'DRAFT',
    paymentStatus: 'UNPAID',
    displayNumber: null,
    businessDate: null,
    cart: { ...ORDER.cart, couponCodes: [] },
    menuVersionId: ORDER.menuVersionId,
    pricedAt: ORDER.receivedAt,
    submittedAt: null,
    quote: {
      ok: true,
      lines: [],
      adjustments: [],
      fees: [],
      subtotalCents: 900,
      discountCents: 0,
      feeCents: 0,
      taxCents: 100,
      totalCents: 1_000,
    },
    createdBy: AI_RELAY_ACTOR,
    createdAt: ORDER.receivedAt,
    updatedAt: ORDER.receivedAt,
    ...over,
  }) as OrderSnapshot;

interface Harness {
  intake: AiRelayIntake;
  sleeps: number[];
  logs: string[];
  results: { id: string; result: AiRelayResult }[];
  claims: string[];
  takeBacks: { id: string; revision: number; reason: string }[];
  creates: number;
  pulls: number;
  tick: (ms: number) => void;
}

/**
 * An intake with a fake service and hub. `pull` answers each pull in turn (an error throws);
 * sleeps are recorded and end at once; the loop stops after `stopAfterSleeps` waits.
 */
function harness(opts: {
  pull: () => Promise<unknown[]>;
  claim?: () => Promise<AiClaim>;
  result?: () => Promise<AiResultTaken>;
  hub?: Partial<AiRelayHub>;
  holds?: () => Promise<boolean>;
  stopAfterSleeps?: number;
}): Harness {
  let t = 0;
  const h: Harness = {
    intake: undefined as unknown as AiRelayIntake,
    sleeps: [],
    logs: [],
    results: [],
    claims: [],
    takeBacks: [],
    creates: 0,
    pulls: 0,
    tick: (ms) => {
      t += ms;
    },
  };
  const client: AiRelayClient = {
    pull: async () => {
      h.pulls += 1;
      return opts.pull();
    },
    claim: async (id) => {
      h.claims.push(id);
      return opts.claim?.() ?? 'CLAIMED';
    },
    result: async (id, result) => {
      h.results.push({ id, result });
      return opts.result?.() ?? 'OK';
    },
  };
  const hub: AiRelayHub = {
    create: (order, onWrite) => {
      h.creates += 1;
      onWrite();
      const s = snapshot();
      return Promise.resolve({
        created: true,
        snapshot: s,
        response: aiAnswer(s, order.externalOrderId),
      });
    },
    get: () => Promise.resolve(undefined),
    request: () => Promise.resolve(undefined),
    takeBack: (id, revision, reason) => {
      h.takeBacks.push({ id, revision, reason });
      return Promise.resolve(snapshot({ fulfillmentStatus: 'CANCELLED', revision: revision + 1 }));
    },
    cancelledByRelay: () => Promise.resolve(true),
    relayedSince: () => Promise.resolve([]),
    ...opts.hub,
  };
  const log: AiRelayLog = {
    info: (msg) => h.logs.push(`info ${msg}`),
    warn: (_obj, msg) => h.logs.push(`warn ${msg}`),
  };
  h.intake = new AiRelayIntake({
    client,
    hub,
    clock: fakeClock('2026-11-11T19:00:00Z'),
    log,
    now: () => t,
    ...(opts.holds === undefined
      ? {}
      : { lease: { takeOver: () => Promise.resolve(), holds: opts.holds } }),
    sleep: async (ms) => {
      h.sleeps.push(ms);
      t += ms;
      if (h.sleeps.length >= (opts.stopAfterSleeps ?? 8)) void h.intake.stop();
      await Promise.resolve();
    },
  });
  return h;
}

const run = async (h: Harness) => {
  h.intake.start();
  // The fake sleep stops the loop; wait for it to end.
  for (let i = 0; i < 1_000 && h.sleeps.length < 100; i++)
    await new Promise((r) => setImmediate(r));
  await h.intake.stop();
};

describe('AI relay intake loop (M7-T13)', () => {
  it('backs off 1 s, 2 s, 5 s, then every 10 s while the service is away, with one log line', async () => {
    const h = harness({
      pull: () => Promise.reject(new Error('connect ECONNREFUSED')),
      stopAfterSleeps: 7,
    });
    await run(h);
    expect(h.sleeps).toEqual([1_000, 2_000, 5_000, 10_000, 10_000, 10_000, 10_000]);
    // One pull per wait: never a spin.
    expect(h.pulls).toBe(7);
    expect(h.logs).toEqual([
      'warn AI phone orders: the ordering service cannot be reached; trying again quietly',
    ]);
  });

  it('logs once when the service is back, and starts the back-off over after it fails again', async () => {
    let n = 0;
    const h = harness({
      pull: () => {
        n += 1;
        // Fails twice, answers once (held, empty), then fails again.
        if (n === 3) return Promise.resolve([]);
        return Promise.reject(new Error('down'));
      },
      stopAfterSleeps: 5,
    });
    await run(h);
    // The empty answer came back at once (a held pull would take its time): it waits 1 s.
    expect(h.sleeps).toEqual([1_000, 2_000, 1_000, 1_000, 2_000]);
    expect(h.logs).toEqual([
      'warn AI phone orders: the ordering service cannot be reached; trying again quietly',
      'info AI phone orders: in touch with the ordering service',
      'warn AI phone orders: the ordering service cannot be reached; trying again quietly',
    ]);
  });

  it('never spins on a service that answers an empty list at once', async () => {
    const h = harness({ pull: () => Promise.resolve([]), stopAfterSleeps: 4 });
    await run(h);
    expect(h.sleeps).toEqual([1_000, 1_000, 1_000, 1_000]);
    expect(h.pulls).toBe(4);
  });

  it('stands by without pulling while another process holds the lease', async () => {
    const h = harness({
      pull: () => Promise.resolve([]),
      holds: () => Promise.resolve(false),
      stopAfterSleeps: 3,
    });
    await run(h);
    expect(h.pulls).toBe(0);
    expect(h.sleeps).toEqual([5_000, 5_000, 5_000]);
    expect(h.logs).toEqual(['info AI phone orders: another hub process takes them']);
  });

  it('claims before it creates, and creates nothing for a withdrawn order', async () => {
    let first = true;
    const h = harness({
      pull: () => {
        const rows = first ? [ORDER] : [];
        first = false;
        return Promise.resolve(rows);
      },
      claim: () => Promise.resolve('WITHDRAWN'),
      stopAfterSleeps: 1,
    });
    await run(h);
    expect(h.claims).toEqual([ORDER.id]);
    expect(h.creates).toBe(0);
    expect(h.results).toEqual([]);
  });

  it('places an order whose total is the one the caller was read', async () => {
    let first = true;
    const order: string[] = [];
    const h = harness({
      pull: () => {
        const rows = first ? [ORDER] : [];
        first = false;
        return Promise.resolve(rows);
      },
      claim: () => {
        order.push('claim');
        return Promise.resolve('CLAIMED');
      },
      hub: {
        create: (o, onWrite) => {
          order.push('create');
          onWrite();
          const s = snapshot();
          return Promise.resolve({
            created: true,
            snapshot: s,
            response: aiAnswer(s, o.externalOrderId),
          });
        },
      },
      stopAfterSleeps: 1,
    });
    await run(h);
    expect(order).toEqual(['claim', 'create']);
    expect(h.results).toEqual([
      { id: ORDER.id, result: { outcome: 'PLACED', order: aiAnswer(snapshot(), 'call-1') } },
    ]);
    expect(h.takeBacks).toEqual([]);
  });

  it('takes the draft back before refusing PRICE_CHANGED, and never says PLACED', async () => {
    let first = true;
    const h = harness({
      pull: () => {
        const rows = first ? [{ ...ORDER, quotedTotalCents: 950 }] : [];
        first = false;
        return Promise.resolve(rows);
      },
      stopAfterSleeps: 1,
    });
    await run(h);
    expect(h.takeBacks).toEqual([
      {
        id: ORDER.id,
        revision: 1,
        reason:
          "AI phone order taken back: the shop's total $10.00 is not the $9.50 the caller was read",
      },
    ]);
    expect(h.results).toEqual([
      {
        id: ORDER.id,
        result: {
          outcome: 'REFUSED',
          code: 'PRICE_CHANGED',
          message:
            "The shop's total is $10.00, not the $9.50 the caller was read. Nothing was placed: quote the order again and read the caller the new total.",
        },
      },
    ]);
  });

  it('answers PLACED when a person already has the draft it meant to take back', async () => {
    let first = true;
    const touched = snapshot({ revision: 2 });
    const h = harness({
      pull: () => {
        const rows = first ? [{ ...ORDER, quotedTotalCents: 950 }] : [];
        first = false;
        return Promise.resolve(rows);
      },
      hub: {
        takeBack: () =>
          Promise.reject(ApiError.conflict('AI_ORDER_IN_REVIEW', 'Staff are checking this order')),
        get: () => Promise.resolve(touched),
      },
      stopAfterSleeps: 1,
    });
    await run(h);
    expect(h.results).toEqual([
      { id: ORDER.id, result: { outcome: 'PLACED', order: aiAnswer(touched, 'call-1') } },
    ]);
  });

  it('says HUB_CANNOT_TAKE_IT in plain words for a failure before anything was written', async () => {
    let first = true;
    const h = harness({
      pull: () => {
        const rows = first ? [ORDER] : [];
        first = false;
        return Promise.resolve(rows);
      },
      hub: {
        create: () => Promise.reject(new Error('relation "orders" secret internal detail')),
      },
      stopAfterSleeps: 1,
    });
    await run(h);
    expect(h.results).toHaveLength(1);
    const result = h.results[0]?.result;
    expect(result).toMatchObject({ outcome: 'REFUSED', code: 'HUB_CANNOT_TAKE_IT' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('never answers blind when the database went away while writing: it checks again later', async () => {
    let first = true;
    let databaseBack = false;
    const made = snapshot();
    const h = harness({
      pull: () => {
        const rows = first ? [ORDER] : [];
        first = false;
        return Promise.resolve(rows);
      },
      hub: {
        create: (_o, onWrite): Promise<AiCreated> => {
          onWrite();
          return Promise.reject(new Error('Connection terminated unexpectedly'));
        },
        get: () =>
          databaseBack ? Promise.resolve(made) : Promise.reject(new Error('database away')),
        request: () => Promise.resolve({ externalOrderId: 'call-1', quotedTotalCents: 1_000 }),
      },
      stopAfterSleeps: 3,
    });
    h.intake.start();
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    expect(h.results).toEqual([]);
    databaseBack = true;
    await run(h);
    expect(h.results).toEqual([
      { id: ORDER.id, result: { outcome: 'PLACED', order: aiAnswer(made, 'call-1') } },
    ]);
  });

  it('sends a result again when its reply is lost, until the service has it', async () => {
    let first = true;
    let replies = 0;
    const h = harness({
      pull: () => {
        const rows = first ? [ORDER] : [];
        first = false;
        return Promise.resolve(rows);
      },
      result: () => {
        replies += 1;
        return replies === 1 ? Promise.reject(new Error('socket hang up')) : Promise.resolve('OK');
      },
      stopAfterSleeps: 3,
    });
    await run(h);
    expect(h.results.map((r) => r.result.outcome)).toEqual(['PLACED', 'PLACED']);
    expect(h.results[1]).toEqual(h.results[0]);
    expect(h.creates).toBe(1);
  });
});

describe('when the service already has an answer (M7-T13)', () => {
  for (const said of ['SETTLED', 'REJECTED'] as const)
    it(`stops sending a result answered ${said}, with one log line`, async () => {
      let first = true;
      const h = harness({
        pull: () => {
          const rows = first ? [ORDER] : [];
          first = false;
          return Promise.resolve(rows);
        },
        result: () => Promise.resolve(said),
        stopAfterSleeps: 4,
      });
      await run(h);
      expect(h.results).toHaveLength(1);
      expect(h.logs.filter((l) => l.includes('not sent again'))).toHaveLength(1);
    });

  it('creates nothing for an order the claim says is settled', async () => {
    let first = true;
    const h = harness({
      pull: () => {
        const rows = first ? [ORDER] : [];
        first = false;
        return Promise.resolve(rows);
      },
      claim: () => Promise.resolve('SETTLED'),
      stopAfterSleeps: 1,
    });
    await run(h);
    expect(h.creates).toBe(0);
    expect(h.results).toEqual([]);
  });
});

describe('what each failure is answered with (M7-T13)', () => {
  const explained = (codes: string[]) =>
    ApiError.unprocessable('ORDER_NOT_PRICEABLE', 'The order cannot be priced as it stands', {
      details: {
        errors: codes.map((code) => ({ code, message: `${code} message`, suggestions: [] })),
        clarifications: codes.map((code) => ({
          code,
          message: `${code} message`,
          ask: `${code} ask`,
          fix: 'none',
          options: [],
        })),
      },
    });

  it('maps the hub route refusals to the contract codes', () => {
    expect(refusalFor(explained(['ITEM_UNKNOWN']))).toMatchObject({
      code: 'ORDER_NOT_PRICEABLE',
      message: 'The order cannot be priced as it stands',
      details: {
        errors: [{ code: 'ITEM_UNKNOWN' }],
        clarifications: [{ ask: 'ITEM_UNKNOWN ask' }],
      },
    });
    expect(refusalFor(explained(['STORE_CLOSED']))).toMatchObject({
      code: 'STORE_CLOSED',
      message: 'STORE_CLOSED ask',
    });
    expect(refusalFor(explained(['ITEM_UNAVAILABLE', 'MODIFIER_UNAVAILABLE']))).toMatchObject({
      code: 'ITEM_UNAVAILABLE',
    });
    expect(refusalFor(explained(['STORE_CLOSED', 'ITEM_UNKNOWN']))?.outcome).toBe('REFUSED');
    expect(refusalFor(explained(['STORE_CLOSED', 'ITEM_UNKNOWN']))).toMatchObject({
      code: 'ORDER_NOT_PRICEABLE',
    });
    for (const code of ['AI_ORDER_TOO_LARGE', 'AI_FULFILLMENT_NOT_SUPPORTED', 'AI_NOTE_TOO_LONG'])
      expect(refusalFor(new ApiError(422, code, 'words for the agent'))).toEqual({
        outcome: 'REFUSED',
        code,
        message: 'words for the agent',
      });
    expect(refusalFor(ApiError.conflict('ORDER_EXISTS', 'An order with this id'))).toMatchObject({
      code: 'HUB_CANNOT_TAKE_IT',
    });
    // The business day is closed (the database's refusal or the hub's).
    expect(refusalFor(Object.assign(new Error('closed'), { code: 'PBD01' }))).toMatchObject({
      code: 'HUB_CANNOT_TAKE_IT',
      message:
        'Sorry, the shop has closed for the day, so nothing was placed. Please call again when the shop is open.',
    });
    // Unknown failures are not definite: the intake decides from whether anything was written.
    expect(refusalFor(new Error('boom'))).toBeUndefined();
    expect(refusalFor(new ApiError(503, 'ORDERS_UNAVAILABLE', 'x'))).toBeUndefined();
  });
});

describe('the ordering service client for phone orders (M7-T13)', () => {
  const serve = async (handler: (req: IncomingMessage, res: ServerResponse) => void) => {
    const server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${String(port)}/`,
      close: () =>
        new Promise<void>((r) => {
          server.closeAllConnections();
          server.close(() => {
            r();
          });
        }),
    };
  };
  const key = ['relay', 'client', 'test', 'key', 'y'.repeat(16)].join('-');
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;

  it('asks with the hold, the key in the header only, and reads the statuses', async () => {
    const seen: {
      method: string | undefined;
      url: string | undefined;
      auth: string | undefined;
      body: string;
    }[] = [];
    const answers: [number, unknown][] = [
      [200, { orders: [{ id: 'x' }] }],
      [200, { claimed: true }],
      [409, { error: { code: 'AI_ORDER_WITHDRAWN' } }],
      [409, { error: { code: 'AI_ORDER_SETTLED' } }],
      [404, { error: { code: 'AI_ORDER_NOT_FOUND' } }],
      [200, { id: 'abc', status: 'REFUSED' }],
      [409, { error: { code: 'AI_ORDER_SETTLED' } }],
      [422, { error: { code: 'AI_RESULT_MISMATCH' } }],
      [503, { error: { code: 'DOWN', message: 'secret body text' } }],
    ];
    const server = await serve((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        const [status, json] = answers.shift() ?? [500, {}];
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      });
    });
    try {
      const client = httpAiRelayClient(server.url, key);
      const signal = new AbortController().signal;
      expect(await client.pull(20, signal)).toEqual([{ id: 'x' }]);
      expect(await client.claim('abc', signal)).toBe('CLAIMED');
      expect(await client.claim('abc', signal)).toBe('WITHDRAWN');
      expect(await client.claim('abc', signal)).toBe('SETTLED');
      expect(await client.claim('abc', signal)).toBe('GONE');
      const refused: AiRelayResult = {
        outcome: 'REFUSED',
        code: 'STORE_CLOSED',
        message: 'Closed',
      };
      expect(await client.result('abc', refused, signal)).toBe('OK');
      expect(await client.result('abc', refused, signal)).toBe('SETTLED');
      expect(await client.result('abc', refused, signal)).toBe('REJECTED');
      const failed = await client.result('abc', refused, signal).catch((e: unknown) => e);
      expect(String(failed)).toBe(
        'Error: ordering service answered 503 to /v1/hub/ai-orders/abc/result',
      );
      expect(seen.map((s) => `${String(s.method)} ${String(s.url)}`)).toEqual([
        'GET /v1/hub/ai-orders?hold=20',
        'POST /v1/hub/ai-orders/abc/claim',
        'POST /v1/hub/ai-orders/abc/claim',
        'POST /v1/hub/ai-orders/abc/claim',
        'POST /v1/hub/ai-orders/abc/claim',
        'POST /v1/hub/ai-orders/abc/result',
        'POST /v1/hub/ai-orders/abc/result',
        'POST /v1/hub/ai-orders/abc/result',
        'POST /v1/hub/ai-orders/abc/result',
      ]);
      expect(seen.every((s) => s.auth === `Bearer ${key}` && !s.url?.includes(key))).toBe(true);
      // The claim takes no body.
      expect(seen.slice(1, 5).map((x) => x.body)).toEqual(['', '', '', '']);
      expect(JSON.parse(seen[5]?.body ?? '')).toEqual(refused);
    } finally {
      await server.close();
    }
  });

  it('ends a held pull at once on abort and leaves no timer behind', async () => {
    const server = await serve(() => {
      // Holds: never answers.
    });
    try {
      const client = httpAiRelayClient(server.url, key);
      const before = timers();
      const stop = new AbortController();
      const pulling = client.pull(20, stop.signal).catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 100));
      const during = timers();
      const started = performance.now();
      stop.abort();
      expect(await pulling).toBeInstanceOf(Error);
      expect(performance.now() - started).toBeLessThan(200);
      await new Promise((r) => setImmediate(r));
      // Its own deadline timer went with it (other timers here may end too, never start).
      expect(timers()).toBeLessThanOrEqual(Math.min(before, during - 1));
    } finally {
      await server.close();
    }
  });

  it('gives up on a claim that takes longer than its deadline', async () => {
    const server = await serve(() => {
      // Never answers.
    });
    try {
      const client = httpAiRelayClient(server.url, key, { callTimeoutMs: 150 });
      const started = performance.now();
      const failed = await client
        .claim('abc', new AbortController().signal)
        .catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(Error);
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      await server.close();
    }
  });
});
