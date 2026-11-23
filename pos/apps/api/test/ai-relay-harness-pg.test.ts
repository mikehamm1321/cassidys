import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AiOrderCreateRequestSchema,
  AiOrderResponseSchema,
  QuoteResultSchema,
  type OrderSnapshot,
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
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { AI_RELAY_ACTOR } from '../src/orders/ai-create';
import { seedStaff, type StaffFixture } from './helpers/staff';
import { scenarios, type Scenario } from './ai-calls/scenarios';
import { judgeCall, type CallEnd, type Verdict } from './ai-calls/judge';
import { FakeOrderingService, fakeServiceKey } from './ai-intake-fake-service';

/**
 * M7-T13: the M7-T10 test calls again, this time with every create going through the
 * ordering service (a fake of its hub-facing routes) and the hub's relay intake instead of
 * the hub's own route. The hub must end each call exactly as the scenario says: the same
 * hand-written kitchen ticket and price, a draft still waiting for staff, the same refusal or
 * clarification. Through this door only quote and create exist (ADR-0018 §7), so a call
 * with a revise or cancel is skipped, and so is a call of quotes only (the ordering service
 * answers those itself); both counts are printed.
 *
 * The fake forwards every create the contract's schema accepts, priced with the hub's own
 * quote (the ordering service prices with the same package; a cart it cannot price goes on
 * with a quoted total of 0), so the hub's refusals are what is under test, as on its route.
 */

const base = testDatabaseBaseUrl();
const ALL = scenarios();
type Skip = 'revise or cancel' | 'quote only';
const skipOf = (s: Scenario): Skip | undefined =>
  s.steps.some((step) => step.do === 'revise' || step.do === 'cancel')
    ? 'revise or cancel'
    : s.steps.some((step) => step.do === 'create')
      ? undefined
      : 'quote only';
const RUN = ALL.filter((s) => skipOf(s) === undefined);

describe.skipIf(!base)('AI test calls through the ordering service (M7-T13)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  let agentKey = '';
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();
  const service = new FakeOrderingService(fakeServiceKey());
  const verdicts: Verdict[] = [];
  let defaults = new Set<string>();
  let menuVersionId = '';

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_ai_relay_calls'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'ai_relay_calls',
        name: 'AI relay calls',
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
    menuVersionId = (await menus.publish(location)).id;
    // Only for the stand-in quote (the ordering service's own, in production).
    agentKey = (
      await new IntegrationKeyStore(db).create({
        id: systemIdGen.next(),
        locationId: location,
        name: 'Quotes (stand-in for the ordering service)',
        scope: 'ai-orders',
        now: clock.now(),
      })
    ).key;
    const url = await service.start();
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'ai_relay_calls',
        AI_ORDER_QUOTES_PER_MINUTE: '10000',
        ONLINE_ORDERING_URL: url,
        ONLINE_ORDERING_KEY: service.key,
        AI_ORDERS_VIA_ORDERING_SERVICE: 'on',
      }),
      db,
      clock,
      outbox: { enabled: false },
      online: { loop: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    const correct = verdicts.filter((v) => v.correct).length;
    const silent = verdicts.filter((v) => v.silentWrong);
    const skipped = (why: Skip) => ALL.filter((s) => skipOf(s) === why).length;
    console.info(
      `[M7-T13] ${String(correct)}/${String(verdicts.length)} correct, ${String(silent.length)} silent wrong (${String(skipped('revise or cancel') + skipped('quote only'))} skipped: ${String(skipped('revise or cancel'))} revise or cancel, ${String(skipped('quote only'))} quote only)` +
        verdicts
          .filter((v) => !v.correct)
          .map((v) => `\n  ✗ ${v.id}: ${v.why}`)
          .join(''),
    );
    await app.close();
    await service.close();
    await db.destroy();
  });

  const quote = (payload: unknown) =>
    app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders/quote',
      headers: { 'x-api-key': agentKey },
      payload: payload as Record<string, unknown>,
    });

  /** The agent's calls as the ordering service answers them; creates go through the hub. */
  async function play(s: Scenario): Promise<CallEnd> {
    const callId = `relay-${s.id}`;
    let last = { status: 0, body: '' };
    let orderId: string | undefined;
    for (const step of s.steps) {
      if (step.do === 'revise' || step.do === 'cancel') throw new Error(`${s.id}: not relayed`);
      const body = {
        fulfillment: step.fulfillment ?? { type: 'PICKUP' },
        cart: { lines: step.lines, ...step.cartExtra },
      };
      if (step.do === 'quote') {
        const res = await quote(body);
        last = { status: res.statusCode, body: res.body };
      } else {
        // The ordering service checks the agent's body against the same contract first.
        const parsed = AiOrderCreateRequestSchema.safeParse({
          externalOrderId: callId,
          caller: { name: 'Harness' },
          ...body,
        });
        if (!parsed.success) {
          last = { status: 400, body: JSON.stringify({ error: { code: 'VALIDATION_FAILED' } }) };
        } else {
          const priced = await quote({
            fulfillment: parsed.data.fulfillment,
            cart: parsed.data.cart,
          });
          const q = priced.statusCode === 200 ? QuoteResultSchema.parse(priced.json()) : undefined;
          const answer = await service.agentCreate({
            externalOrderId: parsed.data.externalOrderId,
            caller: parsed.data.caller,
            fulfillment: parsed.data.fulfillment,
            cart: parsed.data.cart,
            menuVersionId,
            quotedTotalCents: q?.ok === true ? q.totalCents : 0,
          });
          last = { status: answer.status, body: JSON.stringify(answer.body) };
          if (answer.status === 201) {
            const placed = AiOrderResponseSchema.parse(answer.body);
            orderId = placed.orderId;
            // Claimed once, answered once, and the order is the service's own id.
            expect(answer.entry.claims).toBe(1);
            expect(answer.entry.results).toHaveLength(1);
            expect(placed.orderId).toBe(answer.entry.order.id);
            expect(placed.status).toBe('WAITING_FOR_STAFF');
          }
        }
      }
      if (last.status >= 300) break;
    }
    return { last, orderId };
  }

  it('relays at least 90 of the scripted calls; the rest are skipped by an explicit rule', () => {
    expect(RUN.length).toBeGreaterThanOrEqual(90);
    expect(
      RUN.length +
        ALL.filter((s) => skipOf(s) === 'revise or cancel').length +
        ALL.filter((s) => skipOf(s) === 'quote only').length,
    ).toBe(ALL.length);
  });

  it.each(RUN.map((s) => [s.id, s] as const))('%s', async (_id, s) => {
    const verdict = await judgeCall(s, () => play(s), {
      defaults,
      ordersStored: async () =>
        Number(
          (
            await db
              .selectFrom('orders')
              .where('location_id', '=', location)
              .select((eb) => eb.fn.countAll().as('n'))
              .executeTakeFirstOrThrow()
          ).n,
        ),
      order: async (id) => {
        const order = (
          await app.inject({ method: 'GET', url: `/v1/orders/${id}`, headers: staff.owner.headers })
        ).json<OrderSnapshot>();
        // Made by the relay intake, never by a key or a person.
        expect(order.createdBy).toEqual(AI_RELAY_ACTOR);
        return order;
      },
      quote: async (lines) =>
        QuoteResultSchema.parse(
          (await quote({ fulfillment: { type: 'PICKUP' }, cart: { lines } })).json(),
        ),
    });
    verdicts.push(verdict);
    expect(verdict, `"${s.says}"`).toMatchObject({ correct: true });
  });

  it('meets the same bar as the hub route: every relayed call correct, none silent-wrong', () => {
    expect(verdicts).toHaveLength(RUN.length);
    expect(verdicts.filter((v) => !v.correct).map((v) => v.id)).toEqual([]);
    expect(verdicts.filter((v) => v.silentWrong).map((v) => v.id)).toEqual([]);
    expect(service.violations).toEqual([]);
  });
});
