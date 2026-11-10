import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  BusinessDayReviewSchema,
  BusinessDayCloseSchema,
  OrderSnapshotSchema,
} from '@cassidys/contracts';
import type { Scenario } from './scenarios';

/** Runs LAST: close only the runner's throwaway shop, never the dev or live shop. */
export const dailyCloseFinal: Scenario = {
  name: 'daily-close-final',
  async run(page, c) {
    assert.equal(c.hub, 'http://127.0.0.1:4100');
    assert.equal(c.admin, 'http://127.0.0.1:5194');
    await page.goto(c.pos);
    const device = await page.evaluate(() => localStorage.getItem('cassidys.pos.deviceToken'));
    assert.ok(device);
    await page.goto(c.admin);
    await page.evaluate((token) => {
      localStorage.setItem('cassidys.admin.deviceToken', token);
      sessionStorage.removeItem('cassidys.admin.staffToken');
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
      assert.equal(response.status(), 200);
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
    let order = OrderSnapshotSchema.parse(
      await post('/orders', {
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP', note: 'SYNTHETIC final close' },
        cart: {
          lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] }],
          couponCodes: [],
        },
      }),
    );
    order = OrderSnapshotSchema.parse(
      await post(`/orders/${order.id}/submit`, { expectedRevision: order.revision }),
    );
    await page.getByRole('tab', { name: 'Daily close', exact: true }).click();
    await page.getByRole('button', { name: 'Close day', exact: true }).waitFor();
    assert.equal(
      await page.getByRole('button', { name: 'Close day', exact: true }).isDisabled(),
      true,
    );
    assert.ok(order.quote.ok);
    await post('/tenders', {
      orderId: order.id,
      expectedRevision: order.revision,
      tender: 'CASH',
      amountCents: order.quote.totalCents,
      tenderedCents: order.quote.totalCents,
    });
    // Resolve the other scenarios' synthetic orders through ordinary authorized commands.
    // The dedicated runner guarantees this database was freshly created for these tests.
    const listed = (await get('/orders?limit=500')) as { orders: { id: string }[] };
    assert.ok(listed.orders.length < 500);
    for (const row of listed.orders) {
      let current = OrderSnapshotSchema.parse(await get(`/orders/${row.id}`));
      if (['DRAFT', 'CANCELLED', 'COMPLETED'].includes(current.fulfillmentStatus)) continue;
      if (current.paymentStatus === 'UNPAID') {
        await post(`/orders/${row.id}/cancel`, {
          expectedRevision: current.revision,
          reason: 'Synthetic browser scenario finished',
        });
        continue;
      }
      assert.equal(current.paymentStatus, 'PAID');
      assert.ok(['PICKUP', 'DINE_IN'].includes(current.fulfillment.type));
      while (current.fulfillmentStatus !== 'COMPLETED') {
        const action =
          current.fulfillmentStatus === 'ACCEPTED'
            ? 'FIRE'
            : current.fulfillmentStatus === 'IN_PRODUCTION'
              ? 'READY'
              : current.fulfillmentStatus === 'READY'
                ? current.fulfillment.type === 'DINE_IN'
                  ? 'SERVED'
                  : 'PICKED_UP'
                : 'COMPLETED';
        current = OrderSnapshotSchema.parse(
          await post(`/orders/${row.id}/fulfillment`, {
            expectedRevision: current.revision,
            action,
          }),
        );
      }
    }
    const reviewed = BusinessDayReviewSchema.parse(await get('/business-days/review'));
    assert.equal(reviewed.readiness.ready, true);
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    const closeButton = page.getByRole('button', { name: 'Close day', exact: true });
    await closeButton.click();
    const confirmation = page.getByRole('button', { name: 'Confirm and close day' });
    assert.equal(await confirmation.isDisabled(), true);
    await page.getByRole('checkbox', { name: /reviewed/ }).check();
    const bounds = await confirmation.boundingBox();
    assert.ok(bounds && bounds.height >= 56);
    const attempts: { key: string | undefined; body: unknown }[] = [];
    await page.route('**/v1/business-days/close', async (route) => {
      attempts.push({
        key: route.request().headers()['idempotency-key'],
        body: route.request().postDataJSON() as unknown,
      });
      if (attempts.length === 1) {
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        await route.abort('failed');
      } else await route.continue();
    });
    await confirmation.click();
    await page.getByRole('alert').filter({ hasText: 'result is uncertain' }).waitFor();
    await page.getByRole('button', { name: 'Retry this close' }).click();
    await page.getByRole('heading', { name: 'Day closed', exact: true }).waitFor();
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[1], attempts[0]);
    const saved = BusinessDayReviewSchema.parse(await get('/business-days/review'));
    assert.ok(saved.close);
    assert.deepEqual(saved.report.totals, reviewed.report.totals);
    BusinessDayCloseSchema.parse({ ...saved.close, report: saved.report });
    await page.reload();
    await page.getByRole('tab', { name: 'Daily close', exact: true }).click();
    await page.getByRole('heading', { name: 'Day closed', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Close day', exact: true }).count(), 0);
    const refused = await page.request.post(`${c.hub}/v1/orders`, {
      headers: { ...auth, 'idempotency-key': randomUUID() },
      data: {
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [], couponCodes: [] },
      },
    });
    assert.equal(refused.status(), 409);
    assert.equal(
      await page.evaluate<boolean>(
        'document.documentElement.scrollWidth <= document.documentElement.clientWidth',
      ),
      true,
    );
    await page.screenshot({
      path: fileURLToPath(new URL('../../../../logs/daily-close-final.png', import.meta.url)),
      fullPage: true,
    });
  },
};
