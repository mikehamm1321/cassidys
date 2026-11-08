// Called only by the guarded local-development browser runner after staff sign-in.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { URL } from 'node:url';

export async function checkUnpricedDelivery({ page, context, headers, report, shot }) {
  let id;
  const get = async () => {
    const response = await context.request.get(`http://localhost:5173/v1/orders/${id}`, {
      headers: await headers(),
    });
    assert.equal(response.status(), 200);
    return response.json();
  };
  const createPath = 'http://localhost:5173/v1/orders';
  await context.route(createPath, (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON();
    return route.continue({
      postData: JSON.stringify({
        ...body,
        fulfillment: { ...body.fulfillment, deliveryZoneId: 'forged_cheap' },
      }),
    });
  });
  try {
    const created = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === '/v1/orders',
    );
    await page.getByRole('button', { name: /Delivery/ }).click();
    const response = await created;
    assert.equal(response.status(), 201);
    const draft = await response.json();
    id = draft.id;
    assert.equal(draft.quote.ok, false);
    assert.equal(draft.displayNumber, null);
    assert.equal(draft.delivery.eligibility.reason, 'CUSTOMER_REQUIRED');
    assert.equal(draft.fulfillment.deliveryZoneId, undefined);
    await context.unroute(createPath);
    await page.getByText('Price not ready', { exact: true }).waitFor();
    await page.keyboard.press('F3');
    const revised = page.waitForResponse(
      (reply) =>
        reply.request().method() === 'POST' && reply.url().endsWith(`/orders/${id}/revise`),
    );
    await page.getByRole('button', { name: /Bread Sticks/ }).click();
    assert.equal((await revised).status(), 200);
    const meal = await get();
    assert.equal(meal.cart.lines.length, 1);
    assert.equal(meal.quote.ok, false);
    const list = await context.request.get('http://localhost:5173/v1/orders?status=DRAFT', {
      headers: await headers(),
    });
    assert.equal(list.status(), 200);
    const summary = (await list.json()).orders.find((order) => order.id === id);
    assert.equal(summary.totalCents, null);
    assert.equal(summary.lineCount, 1);
    await page.reload();
    await page.getByText('Price not ready', { exact: true }).waitFor();
    await page.getByRole('button', { name: /1 ×.*Bread Sticks/ }).waitFor();
    assert.equal(await page.getByRole('button', { name: /Send to kitchen/ }).isDisabled(), true);
    assert.equal(await page.getByText('Total', { exact: true }).count(), 0);
    await page.keyboard.press('Control+s');
    assert.equal((await get()).revision, meal.revision);
    assert.equal((await get()).fulfillmentStatus, 'DRAFT');
    await shot('unpriced-delivery');
    await page.getByRole('button', { name: /Discard/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click();
    await page.getByRole('heading', { name: 'What kind of order?' }).waitFor();
    const cancelled = await get();
    assert.equal(cancelled.fulfillmentStatus, 'CANCELLED');
    assert.equal(cancelled.quote.ok, false);
    report.checks.push(
      'Delivery draft: forged zone cleared by hub with CUSTOMER_REQUIRED evidence; failed quote, one durable item and null total; reload retains meal/error; Send and Ctrl+S blocked; cancellation retained',
    );
    report.unpricedOrderId = id;
  } finally {
    await context.unroute(createPath);
    if (id) {
      const order = await get();
      if (order.fulfillmentStatus === 'DRAFT') {
        const response = await context.request.post(
          `http://localhost:5173/v1/orders/${id}/cancel`,
          {
            headers: { ...(await headers()), 'idempotency-key': randomUUID() },
            data: {
              expectedRevision: order.revision,
              reason: 'DEV unpriced delivery check completed',
            },
          },
        );
        assert.equal(response.status(), 200);
      }
    }
  }
}
