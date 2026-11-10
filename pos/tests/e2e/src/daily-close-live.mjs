// Read-only report check against the local dev hub. No payments, orders or prices changed.
import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { chromium } from 'playwright-core';
import { assertLocalDev, allowedAdminBrowserUrl } from './live-guard.mjs';

assertLocalDev(process.env, process.argv.slice(2));
assert.equal(process.env.CARD_PAYMENTS, 'off');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const log = (name) => fileURLToPath(new URL(`../../../logs/${name}`, import.meta.url));
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({
  viewport: { width: 1024, height: 768 },
  serviceWorkers: 'block',
});
await context.route('**/*', (route) =>
  allowedAdminBrowserUrl(route.request().url()) ? route.continue() : route.abort(),
);
const page = await context.newPage();
page.setDefaultTimeout(15_000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const checks = [];
try {
  const health = await context.request.get('http://localhost:4000/v1/health');
  assert.equal(health.status(), 200);
  assert.equal((await health.json()).checks.database, 'ok');
  const pairing = execFileSync('pnpm.cmd', ['hub:pair'], {
    cwd: root,
    encoding: 'utf8',
    shell: true,
    windowsHide: true,
  });
  const code = /Pairing code (\d{6})/.exec(pairing)?.[1];
  assert.ok(code);
  await page.goto('http://localhost:5174');
  await page.getByLabel('Pairing code').fill(code);
  await page.getByLabel('Name for this computer').fill('Daily close browser check');
  await page.getByRole('button', { name: 'Pair', exact: true }).click();
  await page.getByLabel('PIN', { exact: true }).fill('1234');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const initialResponse = page.waitForResponse(
    (r) => r.url().endsWith('/v1/business-days/review') && r.status() === 200,
  );
  await page.getByRole('tab', { name: 'Daily close', exact: true }).click();
  const review = await (await initialResponse).json();
  const payload = review.report;
  assert.equal(payload.status, 'PREVIEW');
  const dateBounds = await page.getByLabel('Business date', { exact: true }).boundingBox();
  assert.ok(dateBounds && dateBounds.height >= 56, 'Business date is a 56px touch target');
  await page.getByRole('table', { name: 'Payments recorded' }).waitFor();
  assert.equal(
    await page.getByLabel('Business date', { exact: true }).inputValue(),
    payload.businessDate,
  );
  assert.equal(
    await page.getByRole('button', { name: 'Close day', exact: true }).count(),
    review.close === null ? 1 : 0,
  );
  const money = (cents) =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
  for (const [name, key] of [
    ['Cash', 'cash'],
    ['Credit', 'credit'],
    ['Online', 'online'],
  ]) {
    const row = page
      .getByRole('table', { name: 'Payments recorded' })
      .getByRole('row', { name: new RegExp(`^${name} `) });
    assert.ok((await row.innerText()).includes(money(payload.totals.tenders[key].netCents)));
  }
  assert.equal(await page.locator('html').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await page.screenshot({ path: log('daily-close-preview.png'), fullPage: true });
  checks.push(
    '1024x768 manager preview shows hub business date and exact Cash/Credit/Online amounts without horizontal overflow',
  );
  const future = '2099-01-01';
  await page.getByLabel('Business date', { exact: true }).fill(future);
  await page.getByRole('alert').filter({ hasText: 'future business day' }).waitFor();
  assert.equal(await page.getByRole('table', { name: 'Payments recorded' }).count(), 0);
  await page.getByRole('button', { name: 'Today at the shop', exact: true }).click();
  await page.getByRole('table', { name: 'Payments recorded' }).waitFor();
  checks.push('Future date is refused by hub; previous totals are hidden; Today recovers');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByLabel('PIN', { exact: true }).fill('2345');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('tab', { name: 'Editor', exact: true }).waitFor();
  assert.equal(await page.getByRole('tab', { name: 'Daily close', exact: true }).count(), 0);
  checks.push('Cashier cannot see the Daily close tab');
  assert.deepEqual(errors, []);
  const report = { viewport: '1024x768', businessDate: payload.businessDate, checks };
  await writeFile(log('daily-close-live-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} catch (e) {
  await page.screenshot({ path: log('daily-close-failed.png'), fullPage: true });
  throw e;
} finally {
  await browser.close();
}
