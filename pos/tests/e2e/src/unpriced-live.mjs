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
    report.unpricedOrderId = id;
    assert.equal(draft.quote.ok, false);
    assert.equal(draft.displayNumber, null);
    assert.equal(draft.delivery.eligibility.reason, 'CUSTOMER_REQUIRED');
    assert.equal(draft.fulfillment.deliveryZoneId, undefined);
    await context.unroute(createPath);
    await page.getByText('Price not ready', { exact: true }).waitFor();
    await page.getByRole('button', { name: /^Cheese Pizza/ }).click();
    await page.getByText(/Done adds this pizza to the draft without a price/).waitFor();
    await shot('delivery-pizza-builder');
    const [pizzaReply] = await Promise.all([
      page.waitForResponse(
        (reply) =>
          reply.request().method() === 'POST' && reply.url().endsWith(`/orders/${id}/revise`),
      ),
      page.getByRole('button', { name: 'Done', exact: true }).click(),
    ]);
    assert.equal(pizzaReply.status(), 200);
    await page.getByRole('button', { name: /^Appetizers/ }).click();
    const [revised] = await Promise.all([
      page.waitForResponse(
        (reply) =>
          reply.request().method() === 'POST' && reply.url().endsWith(`/orders/${id}/revise`),
      ),
      page.getByRole('button', { name: /Bread Sticks/ }).click(),
    ]);
    assert.equal(revised.status(), 200);
    const meal = await get();
    assert.equal(meal.cart.lines.length, 2);
    assert.equal(meal.quote.ok, false);
    const list = await context.request.get('http://localhost:5173/v1/orders?status=DRAFT', {
      headers: await headers(),
    });
    assert.equal(list.status(), 200);
    const summary = (await list.json()).orders.find((order) => order.id === id);
    assert.equal(summary.totalCents, null);
    assert.equal(summary.lineCount, 2);
    await page.reload();
    await page.getByText('Price not ready', { exact: true }).waitFor();
    await page.getByRole('button', { name: /1 ×.*Bread Sticks/ }).waitFor();
    assert.equal(await page.getByRole('button', { name: /Send to kitchen/ }).isDisabled(), true);
    assert.equal(await page.getByText('Total', { exact: true }).count(), 0);
    await page.keyboard.press('Control+s');
    assert.equal((await get()).revision, meal.revision);
    assert.equal((await get()).fulfillmentStatus, 'DRAFT');
    await shot('unpriced-delivery');
    await page.getByRole('button', { name: 'Delivery details', exact: true }).click();
    const details = page.getByRole('dialog', { name: 'Delivery details' });
    await details.getByText('Delivery is not confirmed.', { exact: true }).waitFor();
    assert.equal(await details.getByText('Order total', { exact: true }).count(), 0);
    for (const name of ['Check address again', 'Change to pickup', 'Select customer / address']) {
      const rect = await details.getByRole('button', { name, exact: true }).boundingBox();
      assert.ok(rect && rect.height >= 56, `${name} touch target`);
    }
    const recheck = page.waitForResponse(
      (reply) =>
        reply.request().method() === 'POST' && reply.url().endsWith(`/orders/${id}/revise`),
    );
    await details.getByRole('button', { name: 'Check address again' }).click();
    assert.equal((await recheck).status(), 200);
    assert.equal((await get()).quote.ok, false);
    await shot('delivery-details');
    await page.keyboard.press('Escape');
    await details.waitFor({ state: 'hidden' });
    assert.equal((await get()).fulfillmentStatus, 'DRAFT');
    await page.getByRole('button', { name: 'Delivery details', exact: true }).click();
    const pickupReply = page.waitForResponse(
      (reply) =>
        reply.request().method() === 'POST' && reply.url().endsWith(`/orders/${id}/revise`),
    );
    await details.getByRole('button', { name: 'Change to pickup' }).click();
    assert.equal((await pickupReply).status(), 200);
    await details.waitFor({ state: 'hidden' });
    const pickup = await get();
    assert.equal(pickup.fulfillment.type, 'PICKUP');
    assert.equal(pickup.fulfillment.deliveryZoneId, undefined);
    assert.equal(pickup.delivery, null);
    assert.equal(pickup.cart.lines.length, 2);
    assert.equal(pickup.quote.ok, true);
    await page.getByText('Total', { exact: true }).waitFor();
    await shot('delivery-to-pickup');
    await page.getByRole('button', { name: /Discard/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click();
    await page.getByRole('heading', { name: 'What kind of order?' }).waitFor();
    const cancelled = await get();
    assert.equal(cancelled.fulfillmentStatus, 'CANCELLED');
    assert.equal(cancelled.quote.ok, true);
    report.checks.push(
      'Delivery draft: forged zone cleared by hub with CUSTOMER_REQUIRED evidence; unpriced pizza builder and breadsticks retained after reload with null total; Send/Ctrl+S blocked; delivery recheck, Escape isolation and 56px actions pass; pickup clears zone/evidence and restores hub totals; cancellation retained',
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
