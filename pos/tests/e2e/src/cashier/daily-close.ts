import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DailyClosePreviewSchema,
  MenuDocumentSchema,
  OrderSnapshotSchema,
  OrderTendersSchema,
  RecordedTenderResultSchema,
} from '@cassidys/contracts';
import type { Scenario } from './scenarios';

/** Only the cashier runner's isolated hub/database; there are no printers or payment providers. */
export const dailyCloseCorrection: Scenario = {
  name: 'daily-close-correction',
  async run(page, c) {
    await page.goto(c.pos);
    const device = await page.evaluate(() => localStorage.getItem('cassidys.pos.deviceToken'));
    assert.ok(device, 'The runner paired its synthetic terminal');
    await page.goto(c.admin);
    await page.evaluate((token) => {
      localStorage.setItem('cassidys.admin.deviceToken', token);
    }, device);
    await page.reload();
    await page.getByLabel('PIN', { exact: true }).fill('1234');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('tab', { name: 'Daily close', exact: true }).waitFor();
    const auth = await page.evaluate(() => ({
      'x-device-token': localStorage.getItem('cassidys.admin.deviceToken') ?? '',
      authorization: `Bearer ${sessionStorage.getItem('cassidys.admin.staffToken') ?? ''}`,
    }));
    const get = async (path: string): Promise<unknown> => {
      const response = await page.request.get(`${c.hub}/v1${path}`, { headers: auth });
      assert.equal(response.status(), 200, path);
      return response.json();
    };
    const post = async (path: string, data: unknown): Promise<unknown> => {
      const response = await page.request.post(`${c.hub}/v1${path}`, {
        headers: { ...auth, 'idempotency-key': randomUUID() },
        data,
      });
      assert.ok(response.ok(), `${path}: ${String(response.status())}`);
      return response.json();
    };
    const menuResponse = (await get('/menu')) as { document: unknown };
    const food = MenuDocumentSchema.parse(menuResponse.document).items.find(
      (item) => item.id === 'breadsticks' && item.available,
    );
    assert.ok(food?.variants[0]);
    let order = OrderSnapshotSchema.parse(
      await post('/orders', {
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP', note: 'SYNTHETIC cashier close test' },
        cart: {
          lines: [
            {
              lineId: 'close-fixture',
              itemId: food.id,
              variantId: food.variants[0].id,
              quantity: 1,
              modifiers: [],
            },
          ],
          couponCodes: [],
        },
      }),
    );
    order = OrderSnapshotSchema.parse(
      await post(`/orders/${order.id}/submit`, { expectedRevision: order.revision }),
    );
    assert.ok(order.quote.ok);
    const paid = RecordedTenderResultSchema.parse(
      await post('/tenders', {
        orderId: order.id,
        expectedRevision: order.revision,
        tender: 'CASH',
        amountCents: order.quote.totalCents,
        tenderedCents: order.quote.totalCents,
      }),
    );
    order = OrderSnapshotSchema.parse(await get(`/orders/${order.id}`));
    for (const action of ['FIRE', 'READY', 'PICKED_UP', 'COMPLETED'])
      order = OrderSnapshotSchema.parse(
        await post(`/orders/${order.id}/fulfillment`, { expectedRevision: order.revision, action }),
      );
    assert.equal(order.paymentStatus, 'PAID');
    const before = DailyClosePreviewSchema.parse(await get('/reports/daily-close'));
    await page.getByRole('tab', { name: 'Daily close', exact: true }).click();
    await page.getByRole('button', { name: 'Review recorded payments' }).click();
    const choose = () =>
      page.getByRole('button', {
        name: `Correct order #${String(order.displayNumber)}`,
        exact: true,
      });
    await choose().click();
    const form = page.getByRole('form', { name: 'Correct payment record' });
    await form
      .getByLabel('Reason for correction')
      .fill('SYNTHETIC: card slip was recorded as Cash');
    const submit = form.getByRole('button', { name: 'Record as Credit' });
    const bounds = await submit.boundingBox();
    assert.ok(bounds && bounds.height >= 56, 'Correction is a 56px touch target');
    const attempts: { key: string | undefined; body: unknown }[] = [];
    let first = true;
    await page.route('**/v1/tenders/correct', async (route) => {
      attempts.push({
        key: route.request().headers()['idempotency-key'],
        body: route.request().postDataJSON() as unknown,
      });
      if (first) {
        first = false;
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        await route.abort('failed');
      } else await route.continue();
    });
    await submit.click();
    await page.getByRole('alert').filter({ hasText: 'result is uncertain' }).waitFor();
    await page.getByRole('button', { name: 'Retry this correction' }).click();
    await page
      .getByText('Payment record corrected. The order is still paid and completed.', {
        exact: true,
      })
      .waitFor();
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[1], attempts[0]);
    await page.unroute('**/v1/tenders/correct');
    const history = OrderTendersSchema.parse(
      await get(`/orders/${order.id}/tenders`),
    ).payments.find((p) => p.paymentId === paid.paymentId);
    assert.equal(history?.originalTender, 'CASH');
    assert.equal(history.tender, 'CREDIT');
    assert.equal(history.corrections.length, 1);
    const after = DailyClosePreviewSchema.parse(await get('/reports/daily-close'));
    assert.equal(
      after.totals.tenders.cash.netCents,
      before.totals.tenders.cash.netCents - paid.amountCents,
    );
    assert.equal(
      after.totals.tenders.credit.netCents,
      before.totals.tenders.credit.netCents + paid.amountCents,
    );
    assert.equal(after.totals.tenders.shopNetCents, before.totals.tenders.shopNetCents);
    await choose().click();
    await page.getByRole('list', { name: 'Correction history' }).waitFor();
    await page
      .getByLabel('Reason for correction')
      .fill('SYNTHETIC: restore Cash to check both directions');
    await page.getByRole('button', { name: 'Record as Cash' }).click();
    await page
      .getByText('Payment record corrected. The order is still paid and completed.', {
        exact: true,
      })
      .waitFor();
    const final = OrderSnapshotSchema.parse(await get(`/orders/${order.id}`));
    assert.equal(final.fulfillmentStatus, 'COMPLETED');
    assert.equal(final.paymentStatus, 'PAID');
    assert.equal(final.revision, order.revision + 2);
    assert.deepEqual(final.quote, order.quote);
    assert.equal(
      await page.evaluate<boolean>(
        'document.documentElement.scrollWidth <= document.documentElement.clientWidth',
      ),
      true,
    );
    await page.screenshot({
      path: fileURLToPath(new URL('../../../../logs/daily-close-correction.png', import.meta.url)),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByLabel('PIN', { exact: true }).fill(c.pin);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('tab', { name: 'Editor', exact: true }).waitFor();
    assert.equal(await page.getByRole('tab', { name: 'Daily close', exact: true }).count(), 0);
  },
};
