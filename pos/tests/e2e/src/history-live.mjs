// Extends the existing guarded CRM browser session. Synthetic immediate orders only;
// source is submitted for history, never fired, and cancelled through events afterwards.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function checkHistory({ page, context, headers, currentOrder, report, shot }) {
  const origin = 'http://localhost:5173';
  const post = async (path, data) => {
    const response = await context.request.post(`${origin}/v1${path}`, {
      headers: { ...(await headers()), 'idempotency-key': randomUUID() },
      data,
    });
    assert.ok(response.ok(), `${path}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  const get = async (path) => {
    const response = await context.request.get(`${origin}/v1${path}`, { headers: await headers() });
    assert.equal(response.status(), 200);
    return response.json();
  };
  let sourceId;
  let reviseUrl;
  try {
    const targetBefore = await currentOrder();
    assert.equal(targetBefore.fulfillmentStatus, 'DRAFT');
    assert.equal(targetBefore.cart.lines.length, 0);
    assert.ok(targetBefore.customer);
    await page.getByRole('button', { name: 'Order history', exact: true }).click();
    await page.getByText('No submitted orders for this customer yet.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    const published = await get('/menu');
    const food = published.document.items.find(
      (item) => item.id === 'breadsticks' && item.available,
    );
    assert.ok(food?.variants[0], 'Development breadsticks fixture must be available');
    const sourceDraft = await post('/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP', note: 'DEV history fixture: never fire' },
      cart: {
        lines: [
          {
            lineId: 'dev-history-food',
            itemId: food.id,
            variantId: food.variants[0].id,
            quantity: 2,
            modifiers: [],
            note: 'DEV repeat check — extra crispy',
          },
        ],
        couponCodes: [],
        manualDiscount: { kind: 'AMOUNT', cents: 100, reason: 'Synthetic browser comparison' },
      },
    });
    sourceId = sourceDraft.id;
    report.historySourceId = sourceId;
    const attached = await post(`/orders/${sourceId}/revise`, {
      expectedRevision: sourceDraft.revision,
      events: [
        {
          type: 'CustomerSelected',
          selection: {
            customerId: targetBefore.customer.customerId,
            customerVersion: targetBefore.customer.customerVersion,
          },
        },
      ],
    });
    const source = await post(`/orders/${sourceId}/submit`, {
      expectedRevision: attached.revision,
    });
    assert.equal(source.fulfillmentStatus, 'ACCEPTED');
    await page.getByRole('button', { name: 'Order history', exact: true }).click();
    await page.getByRole('button', { name: 'Repeat last order', exact: true }).waitFor();
    await shot('history-list');
    await page.getByRole('button', { name: 'Repeat last order', exact: true }).click();
    await page.getByRole('heading', { name: 'Review repeat', exact: true }).waitFor();
    await page.getByText('DEV repeat check — extra crispy', { exact: true }).waitFor();
    const previewResponse = await context.request.post(
      `${origin}/v1/orders/${targetBefore.id}/repeat-preview`,
      {
        headers: await headers(),
        data: { expectedRevision: targetBefore.revision, sourceOrderId: sourceId },
      },
    );
    assert.equal(previewResponse.status(), 200);
    const preview = await previewResponse.json();
    assert.ok(preview.quote.ok);
    assert.ok(
      preview.totalChangeCents >= 100,
      'Removed synthetic discount must appear, including hub tax effect',
    );
    await page
      .getByText(`Total change: +$${(preview.totalChangeCents / 100).toFixed(2)}`, { exact: true })
      .waitFor();
    const confirm = page.getByRole('button', { name: 'Confirm repeat', exact: true });
    const target = await confirm.boundingBox();
    assert.ok(target && target.height >= 56);
    await shot('history-comparison');
    await page
      .getByText('DEV repeat check — extra crispy', { exact: true })
      .scrollIntoViewIfNeeded();
    await page.getByText('2 × Regular Bread Sticks', { exact: true }).waitFor();
    await shot('history-meal');
    assert.equal((await currentOrder()).cart.lines.length, 0, 'Preview must not mutate draft');

    reviseUrl = `${origin}/v1/orders/${targetBefore.id}/revise`;
    const attempts = [];
    let committed = false;
    await context.route(reviseUrl, async (route) => {
      const request = route.request();
      const body = request.postDataJSON();
      if (!body.events?.some((event) => event.type === 'PreviousOrderRepeated'))
        return route.continue();
      attempts.push({ key: request.headers()['idempotency-key'], body });
      if (!committed) {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        committed = true;
      }
      await route.abort('failed');
    });
    await confirm.click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByText(/1 change waiting for the hub/).waitFor();
    await shot('history-pending');
    await page.reload();
    await page.getByText(/1 change waiting for the hub/).waitFor();
    const replayed = page.waitForRequest(
      (request) => request.method() === 'POST' && request.url() === reviseUrl,
    );
    await context.unroute(reviseUrl);
    const replay = await replayed;
    assert.equal(replay.headers()['idempotency-key'], attempts[0].key);
    assert.deepEqual(replay.postDataJSON(), attempts[0].body);
    await page
      .getByText(/1 change waiting for the hub/)
      .waitFor({ state: 'hidden', timeout: 45_000 });
    const final = await currentOrder();
    assert.equal(final.revision, targetBefore.revision + 1);
    assert.equal(final.fulfillmentStatus, 'DRAFT');
    assert.equal(final.paymentStatus, 'UNPAID');
    assert.deepEqual(final.customer, targetBefore.customer);
    assert.deepEqual(final.fulfillment, targetBefore.fulfillment);
    assert.deepEqual(final.cart, preview.cart);
    assert.deepEqual(final.quote, preview.quote);
    assert.deepEqual(await get(`/orders/${sourceId}`), source);
    await shot('history-confirmed');
    report.checks.push(
      'Empty history, submitted source, hub before/current price diff and saved note reviewed at1024x768; confirm target >=56px',
    );
    report.checks.push(
      'Lost real repeat reply survived reload; replay kept exact key/body, one revision, draft/unpaid/contact preserved, source unchanged',
    );
  } finally {
    if (reviseUrl) await context.unroute(reviseUrl);
    if (sourceId) {
      const source = await get(`/orders/${sourceId}`);
      if (source.fulfillmentStatus !== 'CANCELLED')
        await post(`/orders/${sourceId}/cancel`, {
          expectedRevision: source.revision,
          reason: 'DEV history browser check completed; never fired',
        });
      report.historyCleanup =
        'Synthetic submitted source cancelled through event; history retained. Never fired or paid.';
    }
  }
}
