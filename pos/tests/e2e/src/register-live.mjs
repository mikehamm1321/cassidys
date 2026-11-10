// Reusable M6-T11 check against the local dev hub and loopback printer bench only.
import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { chromium } from 'playwright-core';
import { assertLocalDev, allowedBrowserUrl } from './live-guard.mjs';

assertLocalDev(process.env, process.argv.slice(2));
assert.equal(process.env.CARD_PAYMENTS, 'off', 'Keep card processing switched off');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const log = (name) => new URL(`../../../logs/${name}`, import.meta.url);
const manifest = JSON.parse(await readFile(log('printer-bench.json'), 'utf8'));
assert.ok(manifest.printerId && Number.isInteger(manifest.port), 'Start the dev printer bench');
assert.equal((await readFile(log('printer-bench-mode.txt'), 'utf8')).trim(), 'ready');
const counter = async () =>
  Number(
    await readFile(log('printer-bench-drawer.txt'), 'utf8').catch((e) => {
      if (e.code === 'ENOENT') return '0';
      throw e;
    }),
  );
const before = await counter();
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
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const report = {
  viewport: '1024x768',
  printerId: manifest.printerId,
  before,
  after: null,
  checks: [],
};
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
  assert.ok(code, 'No development pairing code');
  await page.goto('http://localhost:5173');
  await page.getByRole('heading', { name: 'Pair this terminal with the hub' }).waitFor();
  await page.keyboard.type(code);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Owner (dev)', exact: true }).click();
  await page.keyboard.type('1234');
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Start a new order' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'No sale', exact: true }).count(), 0);
  await page.keyboard.press('F10');
  await page.getByRole('heading', { name: 'Print manager', exact: true }).waitFor();
  const printer = page
    .locator('article')
    .filter({
      has: page.getByRole('heading', { name: 'DEV printer bench (loopback)', exact: true }),
    })
    .filter({ has: page.getByText('Enabled · TCP · escpos', { exact: true }) });
  await printer
    .getByRole('button', { name: "Set as this terminal's cash drawer", exact: true })
    .click();
  await printer
    .getByRole('button', { name: "Remove this terminal's cash drawer", exact: true })
    .waitFor();
  await page.screenshot({ path: fileURLToPath(log('register-print-manager.png')), fullPage: true });
  report.checks.push('Manager assigns loopback printer as this terminal drawer');
  await page.getByRole('button', { name: 'Back to orders', exact: true }).click();
  const noSale = page.getByRole('button', { name: 'No sale', exact: true });
  await noSale.waitFor();
  const bounds = await noSale.boundingBox();
  assert.ok(
    bounds && bounds.y >= 0 && bounds.y + bounds.height <= 768,
    'No sale must fit without scrolling',
  );
  for (let i = 1; i <= 2; i++) {
    await noSale.click();
    await page.getByText('No sale logged').waitFor();
    await page
      .getByText(
        'The register should open now. If it stays shut, check its printer or use the key.',
        { exact: true },
      )
      .waitFor();
    const deadline = Date.now() + 10_000;
    while ((await counter()) < before + i && Date.now() < deadline) await page.waitForTimeout(100);
    assert.equal(await counter(), before + i, 'Each press sends exactly one kick');
  }
  report.after = await counter();
  report.checks.push('Two No sale presses each increment the bench once, with no new order');
  await page.getByRole('heading', { name: 'Start a new order' }).waitFor();
  await page.screenshot({ path: fileURLToPath(log('register-no-sale.png')), fullPage: true });
  await page.keyboard.press('F10');
  await printer
    .getByRole('button', { name: "Remove this terminal's cash drawer", exact: true })
    .click();
  await printer
    .getByRole('button', { name: "Set as this terminal's cash drawer", exact: true })
    .waitFor();
  await page.getByRole('button', { name: 'Back to orders', exact: true }).click();
  await noSale.waitFor({ state: 'hidden' });
  report.checks.push('Removing the setting hides No sale again');
  assert.deepEqual(errors, []);
  await writeFile(log('register-live-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} catch (error) {
  await page.screenshot({ path: fileURLToPath(log('register-live-failed.png')), fullPage: true });
  throw error;
} finally {
  await browser.close();
}
