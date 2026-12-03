import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AiOrderResponseSchema,
  AiOrderReviewDetailSchema,
  AiOrderReviewListSchema,
  AiTranscriptReceiptSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  AiTranscriptStore,
  createDb,
  IntegrationKeyStore,
  MenuStore,
  resetAndMigrate,
  sql,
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
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M7-T11 through the hub: the agent's transcript post (key, scope, the switch, size, one per
 * order), that only the redacted text is stored or answered, the review list with each way an
 * AI order ends, and that a cashier cannot read a transcript while a manager's read is audited.
 */
const base = testDatabaseBaseUrl();

/** Things a caller said that must never be stored, answered or logged by the hub. */
const SECRETS = [
  '4111 1111',
  '1111 1111',
  '831 555',
  '555 0100',
  'dana.smith',
  'gmail',
  'Oak Street',
  '742 Oak',
];
const CALL = [
  { speaker: 'AGENT', text: "Thanks for calling Cassidy's, what can I get you?" },
  { speaker: 'CALLER', text: 'Hi, this is Dana. Two breadsticks for pickup please.' },
  { speaker: 'AGENT', text: 'Sure. Can I have a phone number?' },
  { speaker: 'CALLER', text: 'It is 831 555 0100, and my card is 4111 1111' },
  { speaker: 'CALLER', text: '1111 1111, email dana.smith@gmail.com, I live at 742 Oak Street' },
  { speaker: 'AGENT', text: 'We do not take cards on the phone; you can pay at pickup.' },
];

describe.skipIf(!base)('AI call transcripts and the AI order review (M7-T11)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  let agentKey = '';
  let otherAgentKey = '';
  let webKey = '';
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_ai_transcripts'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'ai_transcripts',
        name: 'AI transcripts',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    const keys = new IntegrationKeyStore(db);
    const key = (name: string, scope: 'ai-orders' | 'web-orders') =>
      keys.create({ id: systemIdGen.next(), locationId: location, name, scope, now: clock.now() });
    agentKey = (await key('Phone agent', 'ai-orders')).key;
    otherAgentKey = (await key('Second agent', 'ai-orders')).key;
    webKey = (await key('Web shop', 'web-orders')).key;
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'ai_transcripts',
        AI_ORDER_CREATES_PER_MINUTE: '1000',
      }),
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

  const placeOrder = async (callId: string, key = agentKey) => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { 'x-api-key': key, 'idempotency-key': callId },
      payload: {
        externalOrderId: callId,
        caller: { name: 'Dana', phone: '+1 831 555 0100' },
        fulfillment: { type: 'PICKUP' },
        cart: {
          lines: [
            { itemId: 'breadsticks', variantId: 'regular', quantity: 2 },
            { itemId: 'garlic_knots', variantId: 'regular', quantity: 1 },
          ],
        },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return AiOrderResponseSchema.parse(res.json());
  };
  const postTranscript = (orderId: string, payload: unknown, key = agentKey) =>
    app.inject({
      method: 'POST',
      url: `/v1/integrations/ai-orders/${orderId}/transcript`,
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
  const setSettings = (payload: unknown, headers = staff.owner.headers) =>
    app.inject({
      method: 'PUT',
      url: '/v1/ai-transcripts/settings',
      headers,
      payload: payload as object,
    });
  const code = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string } }).error.code;
  const noSecrets = (text: string) => {
    for (const s of SECRETS) expect(text, `"${s}" leaked`).not.toContain(s);
  };
  const staffPost = (url: string, payload: object, key: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.owner.headers, 'idempotency-key': key },
      payload,
    });

  it('refuses transcripts while the switch is off (the default)', async () => {
    const order = await placeOrder('call-t-off');
    const res = await postTranscript(order.orderId, { lines: CALL });
    expect([res.statusCode, code(res)]).toEqual([403, 'AI_TRANSCRIPTS_OFF']);
    noSecrets(res.body);
    const settings = await app.inject({
      method: 'GET',
      url: '/v1/ai-transcripts/settings',
      headers: staff.manager.headers,
    });
    expect(settings.json()).toEqual({ enabled: false, retentionDays: 30 });
    expect(await db.selectFrom('ai_transcripts').select('order_id').execute()).toEqual([]);
  });

  it('lets the owner switch it on (audited), never a cashier', async () => {
    const cashier = await setSettings({ enabled: true, retentionDays: 30 }, staff.cashier.headers);
    expect(cashier.statusCode).toBe(403);
    const bad = await setSettings({ enabled: true, retentionDays: 365 });
    expect([bad.statusCode, code(bad)]).toEqual([400, 'VALIDATION_FAILED']);
    const on = await setSettings({ enabled: true, retentionDays: 30 });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json()).toEqual({ enabled: true, retentionDays: 30 });
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id'])
      .where('action', '=', 'AI_TRANSCRIPT_SETTINGS_CHANGED')
      .execute();
    expect(audit).toEqual([{ actor_employee_id: staff.owner.employeeId }]);
  });

  it('only the owner switches it on or keeps transcripts longer; a manager may only tighten', async () => {
    // The owner switched it on above (30 days).
    const manager = staff.manager.headers;
    const longer = await setSettings({ enabled: true, retentionDays: 60 }, manager);
    expect([longer.statusCode, code(longer)]).toEqual([403, 'OWNER_ONLY']);
    const shorter = await setSettings({ enabled: true, retentionDays: 7 }, manager);
    expect(shorter.json()).toEqual({ enabled: true, retentionDays: 7 });
    const off = await setSettings({ enabled: false, retentionDays: 7 }, manager);
    expect(off.json()).toEqual({ enabled: false, retentionDays: 7 });
    const on = await setSettings({ enabled: true, retentionDays: 7 }, manager);
    expect([on.statusCode, code(on)]).toEqual([403, 'OWNER_ONLY']);
    expect((await setSettings({ enabled: true, retentionDays: 30 })).statusCode).toBe(200);
  });

  it('refuses a missing or wrong key, the web key and another agent’s order', async () => {
    const order = await placeOrder('call-t-keys');
    const none = await app.inject({
      method: 'POST',
      url: `/v1/integrations/ai-orders/${order.orderId}/transcript`,
      payload: { lines: CALL },
    });
    expect(none.statusCode).toBe(401);
    const wrong = await postTranscript(order.orderId, { lines: CALL }, 'cpk_not_a_real_key');
    expect(wrong.statusCode).toBe(401);
    const web = await postTranscript(order.orderId, { lines: CALL }, webKey);
    expect(web.statusCode).toBe(403);
    const other = await postTranscript(order.orderId, { lines: CALL }, otherAgentKey);
    expect([other.statusCode, code(other)]).toEqual([404, 'NOT_FOUND']);
    const staffOrder = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { ...staff.owner.headers, 'idempotency-key': 'counter-t-1' },
      payload: { channel: 'COUNTER', fulfillment: { type: 'PICKUP' } },
    });
    expect(staffOrder.statusCode, staffOrder.body).toBe(201);
    const counter = await postTranscript(staffOrder.json<OrderSnapshot>().id, { lines: CALL });
    expect(counter.statusCode).toBe(404);
    for (const res of [none, wrong, web, other, counter]) noSecrets(res.body);
  });

  it('stores only the redacted text, answers without it, and stores a repeat once', async () => {
    const order = await placeOrder('call-t-store');
    const res = await postTranscript(order.orderId, { lines: CALL });
    expect(res.statusCode, res.body).toBe(201);
    noSecrets(res.body);
    const receipt = AiTranscriptReceiptSchema.parse(res.json());
    expect(receipt).toMatchObject({ orderId: order.orderId, lineCount: 6 });
    expect(receipt.removed).toEqual({ CARD: 1, PHONE: 1, EMAIL: 1, ADDRESS: 1, NUMBER: 0 });
    expect(Date.parse(receipt.deleteAfter) - Date.parse(receipt.storedAt)).toBe(30 * 86_400_000);

    const stored = await sql<{ lines: string; content_hash: string }>`
      SELECT lines::text AS lines, content_hash FROM ai_transcripts WHERE order_id = ${order.orderId}`.execute(
      db,
    );
    expect(stored.rows).toHaveLength(1);
    noSecrets(stored.rows[0]!.lines);
    const lines = JSON.parse(stored.rows[0]!.lines) as { speaker: string; text: string }[];
    expect(lines.map((l) => l.speaker)).toEqual(CALL.map((l) => l.speaker));
    expect(lines[1]!.text).toBe('Hi, this is Dana. Two breadsticks for pickup please.');
    expect(lines[3]!.text).toContain('[phone removed]');
    expect(lines[4]!.text).toContain('[email removed]');
    expect(lines[4]!.text).toContain('[address removed]');
    // Nothing else the hub keeps holds the text: no retry answer, no audit entry. The card is
    // matched as the caller said it ("4111 1111", spaced or not), never a bare "4111": the rows
    // hold random hex ids, which can contain "4111" by chance (as in settlements-pg.test.ts),
    // and that failed a full check once.
    const anywhere = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM (
        SELECT response_body::text AS t FROM idempotency_keys
        UNION ALL SELECT details::text FROM audit_logs
        UNION ALL SELECT payload::text FROM order_events
      ) x WHERE t LIKE '%4111 1111%' OR t LIKE '%41111111%'
        OR t LIKE '%dana.smith%' OR t LIKE '%Oak Street%'`.execute(db);
    expect(anywhere.rows[0]!.n).toBe(0);

    const again = await postTranscript(order.orderId, { lines: CALL });
    expect(again.statusCode).toBe(200);
    expect(AiTranscriptReceiptSchema.parse(again.json()).storedAt).toBe(receipt.storedAt);
    const different = await postTranscript(order.orderId, {
      lines: [{ speaker: 'CALLER', text: 'my card is 5500 0000 0000 0004' }],
    });
    expect([different.statusCode, code(different)]).toEqual([409, 'AI_TRANSCRIPT_EXISTS']);
    // The card digits as a value of their own; an id in the answer may hold "5500" by chance
    // (R-116).
    expect(different.body).not.toMatch(/(?<![0-9A-Za-z.-])5500(?![0-9A-Za-z-])/);
    expect(different.body).not.toContain('0000 0000');
    const count = await db.selectFrom('ai_transcripts').select('order_id').execute();
    expect(count.filter((r) => r.order_id === order.orderId)).toHaveLength(1);
  });

  it('refuses a late transcript once the caller’s details were cleared (erasure, the caller sweep)', async () => {
    const order = await placeOrder('call-t-erased');
    // What erasure and the caller sweep leave on the AI order.
    await db
      .updateTable('ai_order_requests')
      .set({ caller_name: null, caller_phone: null, caller_address: null })
      .where('order_id', '=', order.orderId)
      .execute();
    const late = await postTranscript(order.orderId, { lines: CALL });
    expect([late.statusCode, code(late)]).toEqual([404, 'NOT_FOUND']);
    noSecrets(late.body);
    expect(
      await db
        .selectFrom('ai_transcripts')
        .select('order_id')
        .where('order_id', '=', order.orderId)
        .execute(),
    ).toEqual([]);
  });

  it('refuses a malformed, invalid or oversized body without quoting it', async () => {
    const order = await placeOrder('call-t-bad');
    const broken = await postTranscript(
      order.orderId,
      '{"lines":[{"speaker":"CALLER","text":"card 4111 1111 1111 1111 dana.smith@gmail.com"',
    );
    expect([broken.statusCode, code(broken)]).toEqual([400, 'BODY_NOT_JSON']);
    const invalid = await postTranscript(order.orderId, {
      lines: [{ speaker: 'SOMEONE', text: 'card 4111 1111 1111 1111' }],
      extra: 'dana.smith@gmail.com',
    });
    expect([invalid.statusCode, code(invalid)]).toEqual([400, 'VALIDATION_FAILED']);
    const huge = await postTranscript(order.orderId, {
      lines: Array.from({ length: 20 }, () => ({
        speaker: 'CALLER',
        text: `card 4111 1111 1111 1111 ${'x'.repeat(2_200)}`,
      })),
    });
    expect([huge.statusCode, code(huge)]).toEqual([400, 'VALIDATION_FAILED']);
    const tooBig = await postTranscript(order.orderId, {
      lines: [{ speaker: 'CALLER', text: `4111 1111 1111 1111 ${'y'.repeat(300_000)}` }],
    });
    expect(tooBig.statusCode).toBe(413);
    for (const res of [broken, invalid, huge, tooBig]) noSecrets(res.body);
    expect(
      await db
        .selectFrom('ai_transcripts')
        .select('order_id')
        .where('order_id', '=', order.orderId)
        .execute(),
    ).toEqual([]);
  });

  it('lists AI orders by how they ended, with what staff changed', async () => {
    // Sent as written.
    const same = await placeOrder('call-t-same');
    expect(
      (
        await staffPost(
          `/v1/orders/${same.orderId}/submit`,
          { expectedRevision: same.revision },
          's-1',
        )
      ).statusCode,
    ).toBe(200);
    // Staff changed a quantity and removed a line, then sent it.
    const changed = await placeOrder('call-t-changed');
    const revised = await staffPost(
      `/v1/orders/${changed.orderId}/revise`,
      {
        expectedRevision: changed.revision,
        events: [
          {
            type: 'LineChanged',
            lineId: 'ai-1',
            line: { lineId: 'ai-1', itemId: 'breadsticks', variantId: 'regular', quantity: 3 },
          },
          { type: 'LineVoided', lineId: 'ai-2', reason: 'Caller changed their mind' },
        ],
      },
      'r-1',
    );
    expect(revised.statusCode, revised.body).toBe(200);
    expect(
      (
        await staffPost(
          `/v1/orders/${changed.orderId}/submit`,
          { expectedRevision: revised.json<OrderSnapshot>().revision },
          's-2',
        )
      ).statusCode,
    ).toBe(200);
    // Staff rejected one; the caller cancelled another.
    const rejected = await placeOrder('call-t-rejected');
    expect(
      (
        await staffPost(
          `/v1/orders/${rejected.orderId}/cancel`,
          { expectedRevision: rejected.revision, reason: 'Prank call' },
          'c-1',
        )
      ).statusCode,
    ).toBe(200);
    const byCaller = await placeOrder('call-t-caller');
    const cancel = await app.inject({
      method: 'POST',
      url: `/v1/integrations/ai-orders/${byCaller.orderId}/cancel`,
      headers: { 'x-api-key': agentKey, 'idempotency-key': 'cancel-t-1' },
      payload: { expectedRevision: byCaller.revision, reason: 'caller hung up' },
    });
    expect(cancel.statusCode, cancel.body).toBe(200);

    const list = await app.inject({
      method: 'GET',
      url: '/v1/ai-orders/review?from=2026-11-11&to=2026-11-11',
      headers: staff.manager.headers,
    });
    expect(list.statusCode, list.body).toBe(200);
    const review = AiOrderReviewListSchema.parse(list.json());
    const row = (id: string) => review.orders.find((o) => o.orderId === id);
    expect(row(same.orderId)).toMatchObject({
      outcome: 'ACCEPTED_UNCHANGED',
      discrepancyCounts: {},
    });
    expect(row(changed.orderId)).toMatchObject({
      outcome: 'ACCEPTED_CHANGED',
      discrepancyCounts: { LINE_CHANGED: 1, LINE_REMOVED: 1, TOTAL_CHANGED: 1 },
    });
    expect(row(rejected.orderId)?.outcome).toBe('REJECTED');
    expect(row(byCaller.orderId)?.outcome).toBe('CANCELLED_BY_CALLER');
    expect(review.counts).toMatchObject({
      acceptedUnchanged: 1,
      acceptedChanged: 1,
      rejected: 1,
      cancelledByCaller: 1,
    });
    expect(review.counts.waiting).toBeGreaterThanOrEqual(1);
    noSecrets(list.body.replace(/"externalOrderId":"[^"]*"/g, ''));

    const detail = await app.inject({
      method: 'GET',
      url: `/v1/ai-orders/${changed.orderId}/review`,
      headers: staff.manager.headers,
    });
    expect(detail.statusCode, detail.body).toBe(200);
    const d = AiOrderReviewDetailSchema.parse(detail.json());
    expect(d.agentLines.map((l) => [l.name, l.quantity])).toEqual([
      ['Breadsticks', 2],
      ['Garlic Knots', 1],
    ]);
    expect(d.sentLines?.map((l) => [l.name, l.quantity])).toEqual([['Breadsticks', 3]]);
    expect(d.discrepancies.map((x) => x.kind).sort()).toEqual(
      ['LINE_CHANGED', 'LINE_REMOVED', 'TOTAL_CHANGED'].sort(),
    );
    expect(d.transcript).toBeNull();

    // Out of range or backwards dates are refused.
    const wide = await app.inject({
      method: 'GET',
      url: '/v1/ai-orders/review?from=2026-01-01&to=2026-11-11',
      headers: staff.manager.headers,
    });
    expect([wide.statusCode, code(wide)]).toEqual([400, 'REVIEW_RANGE_INVALID']);
  });

  it('a cashier cannot read the review or a transcript; a manager’s read is audited', async () => {
    const order = await placeOrder('call-t-read');
    expect((await postTranscript(order.orderId, { lines: CALL })).statusCode).toBe(201);
    for (const url of [
      `/v1/ai-orders/${order.orderId}/review`,
      '/v1/ai-orders/review?from=2026-11-11&to=2026-11-11',
    ]) {
      const res = await app.inject({ method: 'GET', url, headers: staff.cashier.headers });
      expect([res.statusCode, code(res)]).toEqual([403, 'PERMISSION_DENIED']);
    }
    expect(
      await db
        .selectFrom('audit_logs')
        .select('id')
        .where('action', '=', 'AI_TRANSCRIPT_READ')
        .execute(),
    ).toEqual([]);

    const read = await app.inject({
      method: 'GET',
      url: `/v1/ai-orders/${order.orderId}/review`,
      headers: staff.manager.headers,
    });
    expect(read.statusCode, read.body).toBe(200);
    const detail = AiOrderReviewDetailSchema.parse(read.json());
    expect(detail.transcript?.lines).toHaveLength(6);
    expect(detail.order.hasTranscript).toBe(true);
    noSecrets(read.body.replace(/"externalOrderId":"[^"]*"/g, ''));
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'target_id'])
      .where('action', '=', 'AI_TRANSCRIPT_READ')
      .execute();
    expect(audit).toEqual([
      { actor_employee_id: staff.manager.employeeId, target_id: order.orderId },
    ]);
  });

  it('the sweep removes a kept transcript the day after its retention ends', async () => {
    const order = await placeOrder('call-t-sweep');
    expect((await postTranscript(order.orderId, { lines: CALL })).statusCode).toBe(201);
    const transcripts = new AiTranscriptStore(db);
    const now = clock.now().getTime();
    await transcripts.sweep(new Date(now + 30 * 86_400_000));
    expect(await transcripts.get(location, order.orderId)).toBeDefined();
    await transcripts.sweep(new Date(now + 31 * 86_400_000));
    expect(await transcripts.get(location, order.orderId)).toBeUndefined();
    const read = await app.inject({
      method: 'GET',
      url: `/v1/ai-orders/${order.orderId}/review`,
      headers: staff.manager.headers,
    });
    expect(AiOrderReviewDetailSchema.parse(read.json()).transcript).toBeNull();
  });
});
