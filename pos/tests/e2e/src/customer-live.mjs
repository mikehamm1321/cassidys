// Reusable live browser check. Uses only the development hub/POS and synthetic records.
/* global document, window, localStorage, sessionStorage */
import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { chromium } from 'playwright-core';
import { assertLocalDev, allowedBrowserUrl } from './live-guard.mjs';
import { checkHistory } from './history-live.mjs';
import { checkUnpricedDelivery } from './unpriced-live.mjs';
import { checkCallerId } from './caller-live.mjs';
import { checkDriverShifts } from './driver-live.mjs';

assertLocalDev(process.env, process.argv.slice(2));
const root = fileURLToPath(new URL('../../../', import.meta.url));
// src -> e2e -> tests -> root
const logs = fileURLToPath(new URL('../../../logs/', import.meta.url));
await mkdir(logs, { recursive: true });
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
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const originalName = `DEV CRM ${stamp}`,
  changedName = `${originalName} edited`;
const report = {
  browser: 'installed Edge / Playwright Core',
  viewport: '1024x768',
  startedAt: new Date().toISOString(),
  checks: [],
  screenshots: [],
};
let orderId;
const shot = async (name) => {
  const path = `${logs}customer-${name}.png`;
  await page.screenshot({ path, fullPage: true });
  report.screenshots.push(path);
};
const digits = async (value) => {
  for (const digit of value) await page.getByRole('button', { name: digit, exact: true }).click();
};
const apiResponse = (method, suffix) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === method && new URL(response.url()).pathname.endsWith(suffix),
  );
const headers = () =>
  page.evaluate(() => ({
    'x-device-token': localStorage.getItem('cassidys.pos.deviceToken'),
    authorization: `Bearer ${sessionStorage.getItem('cassidys.pos.staffToken')}`,
  }));
const currentOrder = async () => {
  const response = await context.request.get(`http://localhost:5173/v1/orders/${orderId}`, {
    headers: await headers(),
  });
  assert.equal(response.status(), 200);
  return response.json();
};
try {
  const health = await context.request.get('http://localhost:4000/v1/health');
  assert.equal(health.status(), 200);
  assert.equal((await health.json()).checks.database, 'ok');
  const pairing = execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['hub:pair'], {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  const code = /Pairing code (\d{6})/.exec(pairing)?.[1];
  assert.ok(code, 'Could not obtain development pairing code');
  await page.goto('http://localhost:5173');
  await page.getByLabel('Name for this terminal').fill('DEV CRM browser check');
  await digits(code);
  await page.getByRole('button', { name: 'Pair terminal', exact: true }).click();
  await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  await digits('1234');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'What kind of order?' }).waitFor();
  report.checks.push('Fresh profile paired and signed in with development owner PIN');
  await page.getByRole('button', { name: /Incoming calls \(\d+\)/ }).click();
  await page.keyboard.press('F6');
  await page.keyboard.press('F9');
  await page.keyboard.press('F10');
  await page.getByRole('dialog', { name: 'Incoming calls' }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('heading', { name: 'What kind of order?' }).waitFor();
  report.checks.push(
    'New-order caller dialog blocks F6/F9/F10 and Escape returns to the order-type screen',
  );
  await checkUnpricedDelivery({ page, context, headers, report, shot });
  const draftReply = apiResponse('POST', '/v1/orders');
  await page.getByRole('button', { name: /Pickup/ }).click();
  const draft = await (await draftReply).json();
  orderId = draft.id;
  report.orderId = orderId;
  await page.getByRole('button', { name: 'Add customer', exact: true }).click();
  await page.getByRole('button', { name: 'New customer', exact: true }).click();
  await page.getByLabel('Customer name', { exact: true }).fill(originalName);
  await page.getByRole('button', { name: 'Add phone', exact: true }).click();
  await page.getByLabel('Phone 1', { exact: true }).fill('8315550188');
  await page.getByLabel('Phone 1 label', { exact: true }).fill('Home');
  for (const [number, label, street] of [
    [1, 'Home', '100 Synthetic Street'],
    [2, 'Work', '200 Synthetic Street'],
  ]) {
    await page.getByRole('button', { name: 'Add address', exact: true }).click();
    for (const [field, text] of [
      ['Label', label],
      ['Street', street],
      ['City', 'Testville'],
      ['State / region', 'CA'],
      ['Postal code', '95000'],
    ])
      await page.getByLabel(`Address ${number} ${field}`, { exact: true }).fill(text);
    await page
      .getByLabel(`Address ${number} delivery instructions`, { exact: true })
      .fill('Synthetic instructions only');
  }
  await page
    .getByLabel('Private customer notes', { exact: true })
    .fill('Synthetic private note for browser verification');
  await page.getByRole('checkbox', { name: 'VIP', exact: true }).check();
  await shot('editor');
  const createdReply = apiResponse('POST', '/v1/customers');
  await page.getByRole('button', { name: 'Save profile', exact: true }).click();
  const createdResponse = await createdReply;
  assert.equal(createdResponse.status(), 201);
  const created = await createdResponse.json();
  report.customerId = created.customerId;
  await page.getByRole('button', { name: 'Use this customer', exact: true }).click();
  await page.getByRole('button', { name: `Customer: ${originalName}`, exact: true }).waitFor();
  assert.equal((await currentOrder()).customer.address.line1, '100 Synthetic Street');
  report.checks.push(
    'Inline create persisted multiple addresses, phone, VIP and private notes; hub attached primary address',
  );

  await page.getByRole('button', { name: `Customer: ${originalName}`, exact: true }).click();
  await page.getByRole('radio', { name: /Work.*200 Synthetic Street/ }).check();
  await page.getByRole('button', { name: 'Use this customer', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal((await currentOrder()).customer.address.line1, '200 Synthetic Street');
  await page.getByRole('button', { name: `Customer: ${originalName}`, exact: true }).click();
  assert.equal(
    await page.getByRole('radio', { name: /Work.*200 Synthetic Street/ }).isChecked(),
    true,
  );
  await page.getByRole('button', { name: 'Edit profile', exact: true }).click();
  await page.getByLabel('Customer name', { exact: true }).fill(changedName);
  await page.getByRole('button', { name: 'Save profile', exact: true }).click();
  await page.getByRole('button', { name: 'Use this customer', exact: true }).waitFor();
  assert.equal((await currentOrder()).customer.name, originalName);
  await page.getByRole('button', { name: 'Use this customer', exact: true }).click();
  await page.getByRole('button', { name: `Customer: ${changedName}`, exact: true }).waitFor();
  assert.equal((await currentOrder()).customer.address.line1, '200 Synthetic Street');
  await shot('ticket');
  report.checks.push(
    'Explicit non-primary address survives reopen/edit; profile edit does not change order until selected',
  );

  // The real hub commits this save; drop just its response to exercise durable recovery.
  let droppedCommand;
  const customerPath = `http://localhost:5173/v1/customers/${created.customerId}`;
  await context.route(customerPath, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    droppedCommand = {
      key: route.request().headers()['idempotency-key'],
      body: route.request().postDataJSON(),
    };
    const result = await route.fetch();
    assert.equal(result.status(), 200);
    await route.abort('failed');
  });
  await page.getByRole('button', { name: `Customer: ${changedName}`, exact: true }).click();
  await page.getByRole('button', { name: 'Edit profile', exact: true }).click();
  await page
    .getByLabel('Private customer notes', { exact: true })
    .fill('Synthetic lost-response check');
  await page.getByRole('button', { name: 'Save profile', exact: true }).click();
  await page.locator('button:enabled').filter({ hasText: 'Retry saved request' }).waitFor();
  await shot('retry');
  await context.unroute(customerPath);
  await page.reload();
  await page.getByRole('button', { name: `Customer: ${changedName}`, exact: true }).click();
  const replayRequest = page.waitForRequest(
    (request) =>
      request.method() === 'PATCH' && request.url().endsWith(`/customers/${created.customerId}`),
  );
  await page.getByRole('button', { name: 'Retry saved request', exact: true }).click();
  const replay = await replayRequest;
  assert.equal(replay.headers()['idempotency-key'], droppedCommand.key);
  assert.deepEqual(replay.postDataJSON(), droppedCommand.body);
  await page.getByRole('button', { name: 'Use this customer', exact: true }).waitFor();
  const profileReply = await context.request.get(
    `http://localhost:5173/v1/customers/${created.customerId}`,
    { headers: await headers() },
  );
  assert.equal((await profileReply.json()).version, 3);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  report.checks.push(
    'Lost real PATCH reply recovered after reload with identical key/body and only one version advance',
  );

  await context.setOffline(true);
  await page.getByRole('button', { name: `Customer: ${changedName}`, exact: true }).click();
  await page.getByRole('button', { name: 'Remove from order', exact: true }).click();
  await page.getByText('Customer change waiting for the hub', { exact: true }).waitFor();
  await shot('queued');
  await context.setOffline(false);
  await page
    .getByText('Customer change waiting for the hub', { exact: true })
    .waitFor({ state: 'hidden', timeout: 45_000 });
  assert.equal((await currentOrder()).customer, null);
  report.checks.push(
    'Hub-unreachable profile lookup still permits queued detach; real hub replay clears pending state',
  );

  // Returning customer acceptance: two button taps; typing is not a tap.
  let taps = 0;
  await page.getByRole('button', { name: 'Add customer', exact: true }).click();
  taps++;
  await page.getByLabel('Phone lookup', { exact: true }).fill('8315550188');
  const useResult = page.getByRole('button', { name: `Use ${changedName}`, exact: true });
  await useResult.waitFor();
  const rect = await useResult.boundingBox();
  assert.ok(rect && rect.height >= 56);
  await shot('lookup');
  await useResult.click();
  taps++;
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(taps, 2);
  assert.equal((await currentOrder()).customer.customerId, created.customerId);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  report.checks.push(
    'Returning customer attached with two button taps at 1024x768; result target >=56px; no horizontal overflow',
  );
  await checkHistory({ page, context, headers, currentOrder, report, shot });
  await checkCallerId({ page, context, headers, currentOrder, report, shot });
  await checkDriverShifts({ page, context, headers, report, shot });
  assert.deepEqual(failures, []);
  report.completedAt = new Date().toISOString();
  report.result = 'PASS';
} catch (error) {
  report.result = 'FAIL';
  report.error = error.message;
  report.textareaLabels = await page
    .locator('dialog textarea')
    .evaluateAll((elements) =>
      elements.map((element) => ({
        id: element.id,
        labels: [...element.labels].map((label) => label.textContent),
      })),
    )
    .catch(() => []);
  await shot('failure').catch(() => undefined);
  throw error;
} finally {
  await context.setOffline(false);
  // Only this run's draft, retained as a cancellation event; never delete customer/history data.
  if (orderId) {
    try {
      const order = await currentOrder();
      if (order.fulfillmentStatus === 'DRAFT') {
        const response = await context.request.post(
          `http://localhost:5173/v1/orders/${orderId}/cancel`,
          {
            headers: { ...(await headers()), 'idempotency-key': `dev-customer-cleanup-${orderId}` },
            data: { expectedRevision: order.revision, reason: 'DEV CRM browser check completed' },
          },
        );
        assert.equal(response.status(), 200);
        report.cleanup = 'Synthetic draft cancelled; customer and event history retained';
      }
    } catch {
      report.cleanup = 'Draft cleanup needs inspection';
    }
  }
  await writeFile(`${logs}customer-browser-report.json`, `${JSON.stringify(report, null, 2)}\n`);
  await browser.close();
  console.log(JSON.stringify(report, null, 2));
}
