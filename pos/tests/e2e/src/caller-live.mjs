// Extends the guarded local CRM runner. No phone provider or real customer data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function checkCallerId({ page, context, headers, currentOrder, report, shot }) {
  const post = async (path, data) => {
    const response = await context.request.post(`http://localhost:5173/v1${path}`, {
      headers: { ...(await headers()), 'idempotency-key': randomUUID() },
      data,
    });
    assert.equal(response.status(), 201, `${path}: ${await response.text()}`);
    return response.json();
  };
  const stamp = randomUUID();
  const phone = `+183155501${(Date.now() % 100).toString().padStart(2, '0')}`;
  const names = [`DEV CALL A ${stamp}`, `DEV CALL B ${stamp}`];
  const customers = [];
  for (const name of names)
    customers.push(
      await post('/customers', {
        id: randomUUID(),
        details: { name, phones: [{ id: randomUUID(), number: phone, primary: true }] },
      }),
    );
  const frames = [];
  page.on('websocket', (socket) =>
    socket.on('framereceived', ({ payload }) => {
      try {
        const frame = JSON.parse(String(payload));
        if (frame.type === 'event' && frame.topic.startsWith('calls.')) frames.push(frame);
      } catch {
        /* Ignore frames outside the JSON event protocol. */
      }
    }),
  );
  await page.reload();
  await page.getByRole('button', { name: /Incoming calls \(\d+\)/ }).waitFor();
  const before = await currentOrder();
  await page.getByRole('button', { name: /^Cheese Pizza/ }).click();
  await page.locator('.pos-builder-overlay').waitFor();
  const event = {
    externalId: stamp,
    lineLabel: 'DEV line',
    occurredAt: new Date().toISOString(),
    caller: { kind: 'NUMBER', phone },
  };
  const refreshed = page.waitForResponse(
    (response) => response.url().endsWith('/v1/calls/recent') && response.status() === 200,
  );
  const call = await post('/integrations/caller-id', event);
  await refreshed;
  assert.equal((await post('/integrations/caller-id', event)).id, call.id);
  assert.equal(await page.locator('.pos-builder-overlay').isVisible(), true);
  assert.equal(
    await page.getByRole('button', { name: /Incoming calls \(\d+\)/ }).isDisabled(),
    true,
  );
  assert.deepEqual(await currentOrder(), before, 'Caller must not mutate the open ticket');
  await shot('caller-during-builder');
  await page
    .locator('.pos-builder-overlay')
    .getByRole('button', { name: /Cancel/ })
    .click();
  await page.getByRole('button', { name: /Incoming calls \(\d+\)/ }).click();
  await page
    .getByRole('button', { name: new RegExp(`DEV line.*${phone.replace('+', '\\+')}`) })
    .click();
  const review = page.getByRole('button', { name: `Review ${names[1]}`, exact: true });
  await review.waitFor();
  await page.keyboard.press('3');
  await page.keyboard.press('Control+s');
  await page.keyboard.press('F1');
  assert.deepEqual(
    await currentOrder(),
    before,
    'Dialog shortcuts must not alter or submit the ticket',
  );
  assert.equal(
    await page.getByRole('button', { name: `Review ${names[0]}`, exact: true }).isVisible(),
    true,
  );
  const box = await review.boundingBox();
  assert.ok(box && box.height >= 56);
  await shot('caller-shared-matches');
  await review.click();
  const confirm = page.getByRole('button', { name: 'Use this customer', exact: true });
  await confirm.waitFor();
  assert.deepEqual(await currentOrder(), before, 'Review must not attach until confirmed');
  await confirm.click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const attached = await currentOrder();
  assert.equal(attached.customer.customerId, customers[1].customerId);
  assert.equal(attached.revision, before.revision + 1);
  assert.deepEqual(attached.cart, before.cart);
  assert.deepEqual(attached.fulfillment, before.fulfillment);
  assert.deepEqual(attached.quote, before.quote);
  const notice = frames.find((frame) => frame.payload.callId === call.id);
  assert.ok(notice, 'Real websocket must deliver the committed call notification');
  assert.deepEqual(notice.payload, { callId: call.id });
  await page.reload();
  await page.getByRole('button', { name: /Incoming calls \(\d+\)/ }).click();
  await page
    .getByRole('button', { name: new RegExp(`DEV line.*${phone.replace('+', '\\+')}`) })
    .waitFor();
  await shot('caller-recovered');
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(
    await page.locator('html').evaluate((element) => element.scrollWidth <= element.clientWidth),
    true,
  );
  report.checks.push(
    'Caller-ID: real ID-only websocket event, duplicate source retry, no builder interruption or ticket mutation; two exact shared matches, explicit profile confirmation, preserved meal/quote, reload recovery and Escape at1024x768; review target >=56px',
  );
  report.callerId = call.id;
}
