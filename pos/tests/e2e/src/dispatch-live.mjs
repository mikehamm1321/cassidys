// Live dispatch against an isolated synthetic location; no real menu, printer or payment changes.
/* global localStorage, sessionStorage */
import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { chromium } from 'playwright-core';
import { assertLocalDev, allowedBrowserUrl, assertDispatchLocation } from './live-guard.mjs';
import { driverMobileLive } from './driver-mobile-live.mjs';
import { cashSettlementLive } from './cash-live.mjs';
import { cleanupDriverShift } from './dispatch-cleanup.mjs';

const failureMode = process.argv.includes('--failures');
const cashMode = process.argv.includes('--cash');
const driverMode = process.argv.includes('--driver') || failureMode;
assertLocalDev(
  process.env,
  process.argv
    .slice(2)
    .filter((arg) => arg !== '--driver' && arg !== '--failures' && arg !== '--cash'),
);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const logs = new URL('../../../logs/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('dispatch-bench.json', logs), 'utf8'));
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({
  viewport: { width: 1024, height: 768 },
  serviceWorkers: 'block',
});
await context.route('**/*', (route) =>
  allowedBrowserUrl(route.request().url()) ? route.continue() : route.abort(),
);
const page = await context.newPage();
page.setDefaultTimeout(15_000);
const failures = [];
page.on('pageerror', (error) => failures.push(error.message));
const report = {
  startedAt: new Date().toISOString(),
  locationId: manifest.locationId,
  checks: [],
  screenshots: [],
};
const origin = 'http://localhost:5173',
  commandPath = `${origin}/v1/dispatch/commands`;
const orderIds = [],
  shiftIds = [],
  quotes = new Map();
report.fixture = { orderIds, shiftIds };
let fixtureRunId,
  retryRunId,
  intercepted = false;
const headers = () =>
  page.evaluate(() => ({
    'x-device-token': localStorage.getItem('cassidys.pos.deviceToken'),
    authorization: `Bearer ${sessionStorage.getItem('cassidys.pos.staffToken')}`,
  }));
const get = async (path) => {
  const res = await context.request.get(`${origin}/v1${path}`, { headers: await headers() });
  assert.equal(res.status(), 200, await res.text());
  return res.json();
};
const post = async (path, data, status = 200) => {
  const res = await context.request.post(`${origin}/v1${path}`, {
    headers: { ...(await headers()), 'idempotency-key': randomUUID() },
    data,
  });
  assert.equal(res.status(), status, `${path}: ${await res.text()}`);
  return status === 204 ? undefined : res.json();
};
const shot = async (name) => {
  const path = fileURLToPath(new URL(`dispatch-${name}.png`, logs));
  await page.screenshot({ path, fullPage: true });
  report.screenshots.push(path);
};
const reply = () =>
  page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url() === commandPath,
  );
// The bench's synthetic driver PINs (packages/database/seed/dispatch-bench.ts).
const BENCH_PINS = { 'DEV Driver One': '6789', 'DEV Driver Two': '6790' };
/** Q-82: a driver leaves only clocked in. A punch is device-authenticated with the PIN. */
const punch = async (driver, action) => {
  const res = await context.request.post(`${origin}/v1/time-clock/punch`, {
    headers: {
      'x-device-token': (await headers())['x-device-token'],
      'idempotency-key': randomUUID(),
    },
    data: { pin: BENCH_PINS[driver.name], employeeId: driver.id, action },
  });
  const text = await res.text();
  const already = action === 'CLOCK_IN' ? 'TIME_ALREADY_CLOCKED_IN' : 'TIME_NOT_CLOCKED_IN';
  assert.ok(res.status() === 200 || text.includes(already), `${action}: ${text}`);
};
const confirm = async (name) => {
  const response = reply();
  await page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
  assert.equal((await response).status(), 200);
};
try {
  const health = await context.request.get('http://localhost:4000/v1/health');
  assert.equal(health.status(), 200);
  assertDispatchLocation(process.env.LOCATION_ID, manifest, await health.json());
  const pairing = execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['hub:pair'], {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  const code = /Pairing code (\d{6})/.exec(pairing)?.[1];
  assert.ok(code);
  await page.goto(origin);
  await page.getByLabel('Name for this terminal').fill('DEV dispatch browser');
  for (const digit of code) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Pair terminal', exact: true }).click();
  await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'What kind of order?', exact: true }).waitFor();
  const drivers = manifest.employees.filter((e) => e.roleId === 'DRIVER');
  assert.equal(drivers.length, 2);
  for (const driver of drivers) {
    const id = randomUUID();
    await post('/driver-shifts/commands', {
      type: 'OPEN',
      shiftId: id,
      employeeId: driver.id,
      bankCents: 2005,
    });
    shiftIds.push(id);
    // Q-82: clocked in, and (outside the cash scenario, which issues a real $20 bank itself)
    // a $0 bank: no cash moves, so the operational scenarios keep their cash as before.
    await punch(driver, 'CLOCK_IN');
  }
  if (!cashMode) {
    const drawerId = randomUUID();
    await post('/cash/commands', {
      type: 'CREATE_DRAWER',
      drawerId,
      name: `DEV no-cash banks ${drawerId.slice(0, 8)}`,
      openingCents: 0,
    });
    for (const shiftId of shiftIds)
      await post('/cash/commands', {
        type: 'ISSUE_BANK',
        shiftId,
        expectedVersion: 0,
        drawerId,
        amountCents: 0,
        reason: 'Synthetic driver sent out with no cash bank',
      });
  }
  const ready = [];
  for (let i = 0; i < 3; i++) {
    const customerId = randomUUID(),
      addressId = randomUUID(),
      phoneId = randomUUID();
    const customer = await post(
      '/customers',
      {
        id: customerId,
        details: {
          name: `DEV Dispatch Guest ${i + 1}`,
          notes: 'Synthetic browser fixture',
          flags: [],
          phones: [{ id: phoneId, number: `+1831555014${i}`, label: 'Test', primary: true }],
          addresses: [
            {
              id: addressId,
              label: 'Test',
              line1: `${i + 1} Synthetic Street`,
              line2: '',
              city: 'Test',
              region: 'CA',
              postalCode: '95076',
              country: 'US',
              instructions: 'Synthetic fixture only',
              primary: true,
            },
          ],
        },
      },
      201,
    );
    let order = await post(
      '/orders',
      {
        channel: 'PHONE',
        fulfillment: { type: 'DELIVERY', note: 'DEV dispatch fixture' },
        cart: {
          lines: [
            {
              lineId: randomUUID(),
              itemId: 'pizza_cheese',
              variantId: 'large',
              quantity: 1,
              modifiers: [],
            },
          ],
          couponCodes: [],
        },
      },
      201,
    );
    orderIds.push(order.id);
    order = await post(`/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [
        {
          type: 'CustomerSelected',
          selection: {
            customerId: customer.customerId,
            customerVersion: customer.version,
            addressId,
            phoneId,
          },
        },
      ],
    });
    assert.equal(order.quote.ok, true);
    quotes.set(order.id, order.quote.totalCents);
    order = await post(`/orders/${order.id}/submit`, { expectedRevision: order.revision });
    order = await post(`/orders/${order.id}/fulfillment`, {
      expectedRevision: order.revision,
      action: 'FIRE',
    });
    if (i < 2)
      order = await post(`/orders/${order.id}/fulfillment`, {
        expectedRevision: order.revision,
        action: 'READY',
      });
    ready.push(order);
  }
  if (cashMode) {
    fixtureRunId = randomUUID();
    await cashSettlementLive({
      browser,
      context,
      page,
      root,
      logs,
      report,
      ready,
      shiftId: shiftIds[0],
      runId: fixtureRunId,
      get,
      post,
    });
  } else {
    await page.keyboard.press('F3');
    await page.getByRole('heading', { name: 'Dispatch', exact: true }).waitFor();
    const n1 = ready[0].displayNumber,
      n2 = ready[1].displayNumber,
      n3 = ready[2].displayNumber;
    await page.getByRole('button', { name: `Add #${n1}`, exact: true }).waitFor();
    await post(`/orders/${ready[2].id}/fulfillment`, {
      expectedRevision: ready[2].revision,
      action: 'READY',
    });
    await page.getByRole('button', { name: `Add #${n3}`, exact: true }).waitFor();
    report.checks.push('A new kitchen READY event appeared without manual refresh');
    await shot('ready');
    await page.getByRole('button', { name: `Add #${n1}`, exact: true }).click();
    await page.getByRole('button', { name: `Add #${n2}`, exact: true }).click();
    await page.getByRole('button', { name: `Move #${n2} earlier`, exact: true }).click();
    await page.getByRole('button', { name: `Choose ${drivers[0].name}`, exact: true }).click();
    await page.getByRole('button', { name: 'Review departure', exact: true }).click();
    assert.ok(
      (await page.getByRole('dialog').getByRole('listitem').first().innerText()).startsWith(
        `#${n2}`,
      ),
    );
    const confirmBounds = await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Confirm departure', exact: true })
      .boundingBox();
    assert.ok(confirmBounds?.height >= 56);
    await shot('departure');
    const attempts = [];
    await context.route(commandPath, async (route) => {
      const body = route.request().postDataJSON();
      if (body.type !== 'DEPART') return route.continue();
      attempts.push({ key: route.request().headers()['idempotency-key'], body });
      if (!fixtureRunId) {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        fixtureRunId = (await response.json()).runId;
        await route.abort('failed');
      } else await route.continue();
    });
    intercepted = true;
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Confirm departure', exact: true })
      .click();
    await page
      .getByText('Cannot reach the hub. Check the network and try again.', { exact: true })
      .waitFor();
    await shot('pending');
    await page.reload();
    await page.getByRole('heading', { name: 'What kind of order?', exact: true }).waitFor();
    await page.keyboard.press('F3');
    const recovered = reply();
    await page.getByRole('button', { name: 'Retry saved dispatch change', exact: true }).click();
    assert.equal((await recovered).status(), 200);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    let detail = await get(`/dispatch/runs/${fixtureRunId}`);
    assert.equal(detail.run.version, 1);
    assert.deepEqual(
      detail.run.stops.map((s) => s.orderId),
      [ready[1].id, ready[0].id],
    );
    assert.equal(
      await page
        .getByRole('button', { name: `Choose ${drivers[0].name}`, exact: true })
        .isDisabled(),
      true,
    );
    const conflict = await context.request.post(commandPath, {
      headers: { ...(await headers()), 'idempotency-key': randomUUID() },
      data: {
        type: 'DEPART',
        runId: randomUUID(),
        shiftId: shiftIds[1],
        expectedShiftVersion: 1,
        stops: [{ orderId: ready[0].id, expectedRevision: ready[0].revision }],
      },
    });
    assert.equal(conflict.status(), 409);
    await shot('on-road');
    assert.equal(
      await page
        .getByRole('button', { name: `Return ${drivers[0].name}`, exact: true })
        .isDisabled(),
      true,
    );
    if (driverMode) {
      await driverMobileLive({
        browser,
        root,
        logs,
        report,
        numbers: [n2, n1],
        getRun: () => get(`/dispatch/runs/${fixtureRunId}`),
        resolveFailure: failureMode
          ? async () => {
              await page
                .getByRole('button', { name: `Retry delivery #${n1}`, exact: true })
                .click();
              const button = page
                .getByRole('dialog')
                .getByRole('button', { name: 'Confirm retry', exact: true });
              assert.equal(await button.isDisabled(), true);
              await page
                .getByLabel('Reason', { exact: true })
                .fill('Synthetic customer reached; food ready');
              assert.equal(await button.isDisabled(), true);
              await page
                .getByLabel('I confirmed the food is ready for another delivery', { exact: true })
                .check();
              await shot('retry-review');
              const resolutions = [];
              await context.route(commandPath, async (route) => {
                const body = route.request().postDataJSON();
                if (body.type !== 'RESOLVE_RETRY') return route.fallback();
                resolutions.push({ key: route.request().headers()['idempotency-key'], body });
                if (resolutions.length === 1) {
                  const res = await route.fetch();
                  assert.equal(res.status(), 200);
                  await route.abort('failed');
                } else await route.continue();
              });
              await button.click();
              await page
                .getByText('Cannot reach the hub. Check the network and try again.', {
                  exact: true,
                })
                .waitFor();
              await page.reload();
              await page
                .getByRole('heading', { name: 'What kind of order?', exact: true })
                .waitFor();
              await page.keyboard.press('F3');
              const replay = reply();
              await page
                .getByRole('button', { name: 'Retry saved dispatch change', exact: true })
                .click();
              assert.equal((await replay).status(), 200);
              assert.equal(resolutions.length, 2);
              assert.deepEqual(resolutions[0], resolutions[1]);
              await page.getByRole('button', { name: `Add #${n1}`, exact: true }).click();
              await page
                .getByRole('button', { name: `Choose ${drivers[1].name}`, exact: true })
                .click();
              await page.getByRole('button', { name: 'Review departure', exact: true }).click();
              const departure = reply();
              await page
                .getByRole('dialog')
                .getByRole('button', { name: 'Confirm departure', exact: true })
                .click();
              const res = await departure;
              assert.equal(res.status(), 200);
              retryRunId = (await res.json()).runId;
              assert.notEqual(retryRunId, fixtureRunId);
            }
          : undefined,
      });
    } else {
      for (const n of [n2, n1]) {
        await page.getByRole('button', { name: `Mark #${n} delivered`, exact: true }).click();
        await confirm('Confirm delivery');
        await page
          .getByRole('button', { name: `Mark #${n} delivered`, exact: true })
          .waitFor({ state: 'detached' });
      }
      await page.getByRole('button', { name: `Return ${drivers[0].name}`, exact: true }).click();
      await confirm('Confirm return');
    }
    if (failureMode) {
      assert.equal((await get(`/dispatch/runs/${fixtureRunId}`)).run.status, 'RETURNED');
      assert.equal((await get(`/dispatch/runs/${retryRunId}`)).run.status, 'DEPARTED');
      await page.getByRole('button', { name: `Report problem with #${n1}`, exact: true }).click();
      await page.getByLabel('Reason', { exact: true }).fill('Synthetic second attempt refused');
      await confirm('Confirm failure report');
      await page.getByRole('button', { name: `Cancel delivery #${n1}`, exact: true }).click();
      await page.getByLabel('Reason', { exact: true }).fill('Synthetic manager cancellation');
      await shot('cancel-review');
      await confirm('Confirm cancellation');
      await page.getByRole('button', { name: `Return ${drivers[1].name}`, exact: true }).click();
      await confirm('Confirm return');
      const cancelled = await get(`/orders/${ready[0].id}`);
      assert.equal(cancelled.fulfillmentStatus, 'CANCELLED');
      assert.equal(cancelled.paymentStatus, 'UNPAID');
      assert.equal(cancelled.quote.totalCents, quotes.get(cancelled.id));
      const firstAttempt = await get(`/dispatch/runs/${fixtureRunId}`);
      assert.equal(firstAttempt.orders[1].fulfillmentStatus, 'READY');
      assert.equal(firstAttempt.orders[1].customer, null);
      report.checks.push(
        'Manager readiness/reason required; retry reply lost/reloaded/replayed; other driver departed same order before old run returned; original attempt frozen; second attempt failed/cancelled/returned without payment or price change',
      );
    }
    await page.getByText('No active delivery runs.', { exact: true }).waitFor();
    detail = await get(`/dispatch/runs/${fixtureRunId}`);
    assert.equal(detail.run.status, 'RETURNED');
    assert.equal(detail.run.version, failureMode ? 5 : 4);
    for (const order of detail.orders) {
      assert.equal(order.paymentStatus, 'UNPAID');
      assert.equal(order.totalCents, quotes.get(order.id));
    }
    assert.equal((await get(`/driver-shifts/${shiftIds[0]}`)).bankCents, 2005);
    await shot('returned');
    assert.deepEqual(failures, []);
    report.checks.push(
      'Ordered grouped departure survived committed/lost response and reload with the same key/body and one version',
      'Duplicate assignment rejected; busy driver unavailable; unresolved stop blocked return',
      'Explicit stop delivery and return preserved hub totals, unpaid status and2005-cent declared bank',
    );
  }
  report.result = 'PASS';
} catch (error) {
  report.result = 'FAIL';
  report.error = String(error);
  try {
    await shot('failure');
  } catch (screenshotError) {
    report.screenshotError = String(screenshotError);
  }
  throw error;
} finally {
  try {
    if (intercepted) await context.unroute(commandPath);
    for (const cleanupRunId of [fixtureRunId, retryRunId].filter(Boolean)) {
      const exists = await context.request.get(`${origin}/v1/dispatch/runs/${cleanupRunId}`, {
        headers: await headers(),
      });
      // A scenario can fail before DEPART is recorded. There is no run to undo.
      if (exists.status() === 404) continue;
      assert.equal(exists.status(), 200, await exists.text());
      let detail = await get(`/dispatch/runs/${cleanupRunId}`);
      if (detail.run.status === 'DEPARTED') {
        for (const stop of detail.run.stops) {
          if (stop.deliveredAt || stop.resolution) continue;
          const order = await get(`/orders/${stop.orderId}`);
          await post('/dispatch/commands', {
            type: stop.failure ? 'RESOLVE_CANCEL' : 'DELIVER',
            ...(stop.failure ? { reason: 'Synthetic failed-run cleanup' } : {}),
            runId: cleanupRunId,
            expectedVersion: detail.run.version,
            orderId: order.id,
            expectedRevision: order.revision,
          });
          detail = await get(`/dispatch/runs/${cleanupRunId}`);
        }
        await post('/dispatch/commands', {
          type: 'RETURN',
          runId: cleanupRunId,
          expectedVersion: detail.run.version,
        });
      }
    }
    for (const id of orderIds) {
      const order = await get(`/orders/${id}`);
      if (['DRAFT', 'ACCEPTED', 'IN_PRODUCTION', 'READY'].includes(order.fulfillmentStatus))
        await post(`/orders/${id}/cancel`, {
          expectedRevision: order.revision,
          reason: 'Synthetic dispatch browser cleanup',
        });
    }
    // Drivers clock out once their runs are back (a driver out on a run cannot).
    for (const driver of manifest.employees.filter((e) => e.roleId === 'DRIVER'))
      await punch(driver, 'CLOCK_OUT');
    report.cleanupShifts = [];
    for (const id of shiftIds)
      report.cleanupShifts.push(
        await cleanupDriverShift(
          id,
          {
            getShift: (shiftId) => get(`/driver-shifts/${shiftId}`),
            getCash: (shiftId) => get(`/cash/shifts/${shiftId}`),
            closeShift: (shift) =>
              post('/driver-shifts/commands', {
                type: 'CLOSE',
                shiftId: shift.id,
                expectedVersion: shift.version,
              }),
          },
          !cashMode,
        ),
      );
    report.cleanup = cashMode
      ? 'Synthetic cash shift settled and closed, remaining operational shift closed, unused fixture cancelled. All money/events retained; no provider or real funds.'
      : 'Synthetic runs returned; unassigned fixtures cancelled through events. Eligible shifts closed; unpaid/unsettled shifts retained OPEN and listed in cleanupShifts. No cash moved or settlement invented. Create a fresh dispatch bench before the next run; all history retained.';
  } catch (error) {
    report.cleanupError = String(error);
    report.result = 'FAIL';
    process.exitCode = 1;
  }
  report.completedAt = new Date().toISOString();
  await writeFile(
    new URL(
      cashMode
        ? 'cash-browser-report.json'
        : failureMode
          ? 'failed-delivery-browser-report.json'
          : driverMode
            ? 'driver-mobile-browser-report.json'
            : 'dispatch-browser-report.json',
      logs,
    ),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
}
