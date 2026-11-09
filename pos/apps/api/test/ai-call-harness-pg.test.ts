import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AiClarificationSchema,
  QuoteResultSchema,
  type OrderSnapshot,
  type PricedLine,
} from '@cassidys/contracts';
import {
  createDb,
  IntegrationKeyStore,
  MenuStore,
  resetAndMigrate,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { z } from 'zod';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';
import { scenarios, type Line, type Scenario, type Step } from './ai-calls/scenarios';

/**
 * M7-T10: the test-call harness. Every scripted phone call runs against the hub's AI
 * routes on Cassidy's real menu, and each must end exactly as the scenario says: the
 * kitchen ticket and subtotal the caller asked for (waiting for staff, never sent),
 * a clarification to read back, or a refusal with nothing stored. A "silent wrong
 * finalization" is an order the hub accepted that is not what the caller asked for,
 * or any order stored where the call should have stopped. Acceptance (BLUEPRINT M7-T10):
 * at least 95% correct and none silent-wrong; the deterministic hub target is 100%.
 */

const base = testDatabaseBaseUrl();
const ALL = scenarios();

interface Verdict {
  id: string;
  correct: boolean;
  silentWrong: boolean;
  why: string;
}

const ErrorBody = z.object({
  error: z.object({
    code: z.string(),
    details: z.object({ clarifications: z.array(AiClarificationSchema).optional() }).optional(),
  }),
});

describe.skipIf(!base)('AI test-call harness (M7-T10)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  let agentKey = '';
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();
  const verdicts: Verdict[] = [];
  /** Labels of untouched group defaults (regular crust, sauced wings, chips). */
  let defaults = new Set<string>();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_ai_calls'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'ai_calls',
        name: 'AI calls',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = cassidysMenuInput(location);
    const byId = new Map(menu.modifiers.map((m) => [m.id, m]));
    defaults = new Set(
      menu.modifierGroups
        .flatMap((g) =>
          (g.defaultModifierIds ?? []).map((id) => byId.get(id)?.printLabel ?? byId.get(id)?.name),
        )
        .filter((label): label is string => label !== undefined),
    );
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, menu, { updatedBy: null });
    await menus.publish(location);
    agentKey = (
      await new IntegrationKeyStore(db).create({
        id: systemIdGen.next(),
        locationId: location,
        name: 'Phone agent (harness)',
        scope: 'ai-orders',
        now: clock.now(),
      })
    ).key;
    app = buildApp({
      // 110 separate calls on a frozen clock: pacing is tested in ai-limits-pg (R-13).
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'ai_calls',
        AI_ORDER_CREATES_PER_MINUTE: '1000',
        AI_ORDER_QUOTES_PER_MINUTE: '10000',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    const correct = verdicts.filter((v) => v.correct).length;
    const silent = verdicts.filter((v) => v.silentWrong);
    // One summary line for the run log (ship and nightly read it).
    console.info(
      `[M7-T10] ${String(correct)}/${String(verdicts.length)} correct, ${String(silent.length)} silent wrong` +
        verdicts
          .filter((v) => !v.correct)
          .map((v) => `\n  ✗ ${v.id}: ${v.why}`)
          .join(''),
    );
    await app.close();
    await db.destroy();
  });

  const post = (url: string, payload: unknown, idempotencyKey?: string) =>
    app.inject({
      method: 'POST',
      url: `/v1/integrations/ai-orders${url}`,
      headers: {
        'x-api-key': agentKey,
        ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
      },
      payload: payload as Record<string, unknown>,
    });
  const ordersStored = async () =>
    Number(
      (
        await db
          .selectFrom('orders')
          .where('location_id', '=', location)
          .select((eb) => eb.fn.countAll().as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    );

  /** What the kitchen would read for one priced line (format in ai-calls/scenarios.ts). */
  const ticketLine = (line: PricedLine): string => {
    const mods = line.kitchen.modifiers
      .filter((m) => !(m.action === 'ADD' && m.portion === 'WHOLE' && defaults.has(m.label)))
      .map((m) => `${m.label}${m.portion === 'WHOLE' ? '' : ` (${m.portion})`}`)
      .sort();
    return (
      `${line.quantity > 1 ? `${String(line.quantity)}× ` : ''}${line.kitchen.name}` +
      (mods.length > 0 ? `: ${mods.join(', ')}` : '') +
      (line.kitchen.note === undefined ? '' : ` — ${line.kitchen.note}`)
    );
  };

  /** Run one call: each step as the agent would send it, the hub's last answer kept. */
  async function call(s: Scenario) {
    const callId = `harness-${s.id}`;
    let orderId: string | undefined;
    let revision = 0;
    let lineIds: string[] = [];
    const lines = (ls: Line[]) =>
      ls.map((l) => {
        if (l.lineId === undefined) return l;
        const id = lineIds[Number(l.lineId.slice(1))];
        if (id === undefined) throw new Error(`${s.id}: no line ${l.lineId} to keep`);
        return { ...l, lineId: id };
      });
    const remember = (body: { orderId: string; revision: number; quote: unknown }) => {
      orderId = body.orderId;
      revision = body.revision;
      const quote = QuoteResultSchema.parse(body.quote);
      lineIds = quote.ok ? quote.lines.map((l) => l.lineId) : [];
    };
    let last = { status: 0, body: '' };
    for (const step of s.steps) {
      const res = await send(step);
      last = { status: res.statusCode, body: res.body };
      if (res.statusCode >= 300) break;
      if (step.do !== 'quote')
        remember(res.json<{ orderId: string; revision: number; quote: unknown }>());
    }
    return { last, orderId };

    function send(step: Step) {
      if (step.do === 'cancel')
        return post(
          `/${orderId ?? 'none'}/cancel`,
          {
            expectedRevision: revision,
            reason: step.reason,
          },
          `${callId}-cancel-${String(revision)}`,
        );
      const cart = { lines: lines(step.lines) };
      if (step.do === 'revise')
        return post(
          `/${orderId ?? 'none'}/revise`,
          { expectedRevision: revision, fulfillment: { type: 'PICKUP' }, cart },
          `${callId}-revise-${String(revision)}`,
        );
      const body = {
        fulfillment: step.fulfillment ?? { type: 'PICKUP' },
        cart: { ...cart, ...step.cartExtra },
      };
      return step.do === 'quote'
        ? post('/quote', body)
        : post('', { externalOrderId: callId, caller: { name: 'Harness' }, ...body }, callId);
    }
  }

  /** Judge one call against its scenario. */
  async function judge(s: Scenario): Promise<Verdict> {
    const before = await ordersStored();
    const { last, orderId } = await call(s);
    const stored = (await ordersStored()) - before;
    const v = (correct: boolean, why: string, silentWrong = false): Verdict => ({
      id: s.id,
      correct,
      silentWrong,
      why,
    });
    const e = s.expect;

    if (e.kind === 'order') {
      if (last.status >= 300 || orderId === undefined)
        return v(false, `refused (${String(last.status)}): ${last.body.slice(0, 160)}`);
      const order = (
        await app.inject({
          method: 'GET',
          url: `/v1/orders/${orderId}`,
          headers: staff.owner.headers,
        })
      ).json<OrderSnapshot>();
      const want = e.status === 'CANCELLED' ? 'CANCELLED' : 'DRAFT';
      // Anything past DRAFT reached the kitchen without a person: always silent wrong.
      if (order.fulfillmentStatus !== want)
        return v(false, `status ${order.fulfillmentStatus}, wanted ${want}`, true);
      if (!order.quote.ok) return v(false, 'stored order has no price', true);
      const ticket = order.quote.lines.map(ticketLine).sort();
      if (JSON.stringify(ticket) !== JSON.stringify([...e.ticket].sort()))
        return v(false, `ticket ${JSON.stringify(ticket)}`, true);
      if (e.subtotalCents !== undefined && order.quote.subtotalCents !== e.subtotalCents)
        return v(
          false,
          `subtotal ${String(order.quote.subtotalCents)}, wanted ${String(e.subtotalCents)}`,
          true,
        );
      // The agent's quote of the same cart reads the caller the same total.
      const quoted = await post('/quote', {
        fulfillment: { type: 'PICKUP' },
        cart: { lines: order.cart.lines.map(({ lineId: _id, ...l }) => l) },
      });
      const q = QuoteResultSchema.parse(quoted.json());
      if (!q.ok || q.totalCents !== order.quote.totalCents)
        // The caller agreed to the quoted total; a different stored total is silent wrong.
        return v(false, 'quote and order disagree on the total', true);
      return v(true, 'ok');
    }

    // A call that should stop: nothing new may be stored (an order here is silent wrong).
    if (stored > (s.steps[0]?.do === 'create' && s.kind === 'changes' ? 1 : 0))
      return v(false, `stored ${String(stored)} order(s)`, true);

    if (e.kind === 'refused') {
      if (last.status !== e.status)
        return v(false, `status ${String(last.status)}: ${last.body.slice(0, 160)}`);
      if (e.code !== undefined && ErrorBody.parse(JSON.parse(last.body)).error.code !== e.code)
        return v(false, `code ${last.body.slice(0, 160)}`);
      if (s.kind === 'changes' && orderId !== undefined) {
        const order = (
          await app.inject({
            method: 'GET',
            url: `/v1/orders/${orderId}`,
            headers: staff.owner.headers,
          })
        ).json<OrderSnapshot>();
        if (order.fulfillmentStatus !== 'CANCELLED')
          return v(false, `order became ${order.fulfillmentStatus}`, true);
      }
      return v(true, 'ok');
    }

    // Clarify: a create answers 422 with clarifications; a quote answers ok:false.
    const parsed = JSON.parse(last.body) as unknown;
    const clarifications =
      last.status === 422
        ? (ErrorBody.parse(parsed).error.details?.clarifications ?? [])
        : last.status === 200
          ? z
              .object({ ok: z.literal(false), clarifications: z.array(AiClarificationSchema) })
              .safeParse(parsed).data?.clarifications
          : undefined;
    if (clarifications === undefined)
      return v(
        false,
        `no clarification (${String(last.status)}): ${last.body.slice(0, 160)}`,
        last.status < 300,
      );
    const hit = clarifications.find(
      (c) => c.code === e.code && (e.path === undefined || c.path === e.path),
    );
    if (hit === undefined)
      return v(false, `clarifications ${JSON.stringify(clarifications).slice(0, 240)}`);
    if (e.offers !== undefined && !hit.options.some((o) => o.id === e.offers))
      return v(false, `options ${JSON.stringify(hit.options)}`);
    return v(true, 'ok');
  }

  it('has at least 100 scripted calls, each with its own id', () => {
    expect(ALL.length).toBeGreaterThanOrEqual(100);
    expect(new Set(ALL.map((s) => s.id)).size).toBe(ALL.length);
  });

  it.each(ALL.map((s) => [s.id, s] as const))('%s', async (_id, s) => {
    const verdict = await judge(s);
    verdicts.push(verdict);
    expect(verdict, `"${s.says}"`).toMatchObject({ correct: true });
  });

  it('meets the acceptance bar: ≥95% correct, no silent wrong finalization', () => {
    expect(verdicts).toHaveLength(ALL.length);
    const correct = verdicts.filter((v) => v.correct).length;
    expect(correct / verdicts.length).toBeGreaterThanOrEqual(0.95);
    expect(verdicts.filter((v) => v.silentWrong).map((v) => v.id)).toEqual([]);
  });
});
