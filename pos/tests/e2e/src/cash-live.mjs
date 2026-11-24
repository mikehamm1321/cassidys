// Invoked only by dispatch-live's guarded synthetic location and fresh order setup.
/* global document, window */
import assert from 'node:assert/strict';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, URL } from 'node:url';
import { allowedDriverBrowserUrl } from './live-guard.mjs';
const decimal = (cents) => `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;

export async function cashSettlementLive({
  browser,
  context,
  page,
  root,
  logs,
  report,
  ready,
  shiftId,
  runId,
  get,
  post,
}) {
  const drawerId = randomUUID(),
    origin = 'http://localhost:5173';
  const cashOrder = ready[0],
    cardOrder = ready[1];
  const cashTotal = cashOrder.quote.totalCents;
  const screenshot = async (target, name) => {
    const path = fileURLToPath(new URL(`cash-${name}.png`, logs));
    await target.screenshot({ path, fullPage: true });
    report.screenshots.push(path);
  };
  const moneyReply = (target, base) =>
    target.waitForResponse(
      (r) => r.url() === `${base}/v1/cash/commands` && r.request().method() === 'POST',
    );
  const confirm = async (target, base, label) => {
    const reply = moneyReply(target, base);
    await target.getByRole('dialog').getByRole('button', { name: label, exact: true }).click();
    const response = await reply;
    assert.equal(response.status(), 200, await response.text());
    await target.getByRole('dialog').waitFor({ state: 'detached' });
    return response.json();
  };
  const managerCash = async () => {
    await page.getByRole('button', { name: 'Driver shifts', exact: true }).click();
    await page.getByRole('button', { name: 'Manage DEV Driver One', exact: true }).click();
    await page.getByRole('button', { name: 'Cash collection and settlement', exact: true }).click();
    await page.getByRole('heading', { name: 'Cash — DEV Driver One', exact: true }).waitFor();
  };
  await managerCash();
  await page.getByRole('button', { name: 'Add drawer with initial count', exact: true }).click();
  await page.getByLabel('Drawer name', { exact: true }).fill(`DEV Cash ${drawerId.slice(0, 8)}`);
  await page.getByLabel('Initial counted drawer cash', { exact: true }).fill('100.00');
  const created = await confirm(page, origin, 'Confirm initial drawer count');
  const selectedDrawer = created.drawerId;
  await page.getByRole('button', { name: 'Issue starting bank', exact: true }).click();
  await page
    .getByRole('combobox', { name: 'Cash drawer', exact: true })
    .selectOption(selectedDrawer);
  await page.getByLabel('Bank cash handed to driver', { exact: true }).fill('20.00');
  await page.getByLabel('Reason', { exact: true }).fill('Synthetic actual bank issued');
  await confirm(page, origin, 'Confirm bank issued');
  assert.equal((await get(`/cash/shifts/${shiftId}`)).cash.projection.cashBalanceCents, 2000);
  await screenshot(page, 'bank');
  execFileSync(
    process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    [
      '--filter',
      '@cassidys/database',
      'exec',
      'tsx',
      '--env-file-if-exists=../../.env',
      'seed/cash-bench.ts',
      '--dev',
      '--order',
      cardOrder.id,
    ],
    { cwd: root, encoding: 'utf8', shell: process.platform === 'win32', windowsHide: true },
  );
  const freshCard = await get(`/orders/${cardOrder.id}`);
  // Q-82: the bank above is recorded and dispatch-live clocked the driver in, so they may leave.
  await post('/dispatch/commands', {
    type: 'DEPART',
    runId,
    shiftId,
    expectedShiftVersion: 1,
    stops: [
      { orderId: cashOrder.id, expectedRevision: cashOrder.revision },
      { orderId: cardOrder.id, expectedRevision: freshCard.revision },
    ],
  });
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
  });
  await mobile.route('**/*', (route) =>
    allowedDriverBrowserUrl(route.request().url()) ? route.continue() : route.abort(),
  );
  const driver = await mobile.newPage(),
    mobileOrigin = 'http://localhost:5177';
  driver.setDefaultTimeout(15000);
  const errors = [];
  driver.on('pageerror', (error) => errors.push(error.message));
  try {
    const pairing = execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['hub:pair'], {
      cwd: root,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    const code = /Pairing code (\d{6})/.exec(pairing)?.[1];
    assert.ok(code);
    await driver.goto(mobileOrigin);
    for (const digit of code)
      await driver.getByRole('button', { name: digit, exact: true }).click();
    await driver.getByRole('button', { name: 'Pair device', exact: true }).click();
    for (const digit of '6789')
      await driver.getByRole('button', { name: digit, exact: true }).click();
    await driver.getByRole('button', { name: 'Sign in', exact: true }).click();
    await driver.getByRole('button', { name: 'My cash', exact: true }).click();
    await driver.getByRole('heading', { name: 'My cash', exact: true }).waitFor();
    assert.equal(
      await driver.getByRole('button', { name: 'Pay card tips', exact: true }).count(),
      0,
    );
    const attempts = [],
      commandPath = `${mobileOrigin}/v1/cash/commands`;
    await mobile.route(commandPath, async (route) => {
      const body = route.request().postDataJSON();
      if (body.type !== 'CAPTURE_CASH') return route.continue();
      attempts.push({ key: route.request().headers()['idempotency-key'], body });
      if (attempts.length === 1) {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        await route.abort('failed');
      } else await route.continue();
    });
    await driver
      .getByRole('button', { name: `Collect cash for #${cashOrder.displayNumber}`, exact: true })
      .click();
    await driver.getByLabel('Amount applied to order', { exact: true }).fill(decimal(cashTotal));
    await driver
      .getByLabel('Cash received from customer', { exact: true })
      .fill(decimal(cashTotal + 500));
    await screenshot(driver, 'mobile-collect-review');
    await driver.getByRole('button', { name: 'Confirm cash collected', exact: true }).click();
    await driver.getByText('Cannot reach the hub. Reconnect and retry.', { exact: true }).waitFor();
    await driver.reload();
    await driver.getByRole('button', { name: 'My cash', exact: true }).click();
    const reply = moneyReply(driver, mobileOrigin);
    await driver.getByRole('button', { name: 'Retry saved cash action', exact: true }).click();
    const recovered = await (await reply).json();
    assert.equal(recovered.changeCents, 500);
    assert.equal(recovered.remainingCents, 0);
    assert.deepEqual(attempts[1], attempts[0]);
    await driver
      .getByText('Cash recorded. Give $5.00 change. $0.00 remains due.', { exact: true })
      .waitFor();
    await screenshot(driver, 'mobile-recovered');
    await mobile.unroute(commandPath);
    await driver.getByRole('button', { name: 'Declare additional cash tips', exact: true }).click();
    await driver.getByLabel('Additional cash tips kept by driver', { exact: true }).fill('12.00');
    await confirm(driver, mobileOrigin, 'Confirm additional cash tips');
    await driver.getByRole('button', { name: 'My run', exact: true }).click();
    for (const order of [cashOrder, cardOrder]) {
      await driver
        .getByRole('button', { name: `Mark #${order.displayNumber} delivered`, exact: true })
        .click();
      const delivery = driver.waitForResponse(
        (r) =>
          r.url() === `${mobileOrigin}/v1/dispatch/commands` && r.request().method() === 'POST',
      );
      await driver
        .getByRole('dialog')
        .getByRole('button', { name: 'Confirm delivery', exact: true })
        .click();
      const response = await delivery;
      assert.equal(response.status(), 200, await response.text());
      await driver.getByRole('dialog').waitFor({ state: 'detached' });
    }
    await driver.getByRole('button', { name: 'Return to shop', exact: true }).click();
    const returned = driver.waitForResponse(
      (r) => r.url() === `${mobileOrigin}/v1/dispatch/commands` && r.request().method() === 'POST',
    );
    await driver
      .getByRole('dialog')
      .getByRole('button', { name: 'Confirm return', exact: true })
      .click();
    assert.equal((await returned).status(), 200);
    await driver.getByRole('button', { name: 'My cash', exact: true }).click();
    await driver.getByText('Card tips still owed: $35.00', { exact: true }).waitFor();
    assert.equal(
      await driver.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
    );
    await screenshot(driver, 'mobile-returned');
    report.checks.push(
      'Driver cash capture committed/lost reply/reload/exact retry once; hub change500; delivery used refreshed payment revision; retained cash tips1200; successful card tip3500',
    );
  } finally {
    await mobile.close();
  }
  await page.getByRole('button', { name: 'Refresh cash', exact: true }).click();
  await page.getByText('Card tips still owed: $35.00', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Receive cash hand-in', exact: true }).click();
  await page
    .getByRole('combobox', { name: 'Cash drawer', exact: true })
    .selectOption(selectedDrawer);
  await page
    .getByLabel('Cash counted and received by manager', { exact: true })
    .fill(decimal(2000 + cashTotal - 500));
  await page
    .getByLabel('Reason', { exact: true })
    .fill('Synthetic counted cash received with receipts');
  await confirm(page, origin, 'Confirm cash received');
  const payoutAttempts = [],
    path = `${origin}/v1/cash/commands`;
  await context.route(path, async (route) => {
    const body = route.request().postDataJSON();
    if (body.type !== 'PAY_CARD_TIPS') return route.continue();
    payoutAttempts.push({ key: route.request().headers()['idempotency-key'], body });
    if (payoutAttempts.length === 1) {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort('failed');
    } else await route.continue();
  });
  try {
    await page.getByRole('button', { name: 'Pay card tips', exact: true }).click();
    await page
      .getByRole('combobox', { name: 'Cash drawer', exact: true })
      .selectOption(selectedDrawer);
    await page.getByLabel('Card tips paid in cash', { exact: true }).fill('35.00');
    await screenshot(page, 'payout-review');
    await page.getByRole('button', { name: 'Confirm card tips paid', exact: true }).click();
    await page.getByRole('button', { name: 'Retry saved cash action', exact: true }).waitFor();
    await page.reload();
    await managerCash();
    const reply = moneyReply(page, origin);
    await page.getByRole('button', { name: 'Retry saved cash action', exact: true }).click();
    assert.equal((await reply).status(), 200);
    assert.deepEqual(payoutAttempts[1], payoutAttempts[0]);
    await page.getByText('Card tips still owed: $0.00', { exact: true }).waitFor();
  } finally {
    await context.unroute(path);
  }
  await page.getByRole('button', { name: 'Review settlement', exact: true }).click();
  await page.getByLabel('All counted cash has been received and recorded', { exact: true }).check();
  await page.getByLabel('Receipts have been received', { exact: true }).check();
  assert.equal(
    await page.getByRole('button', { name: 'Confirm settlement', exact: true }).isDisabled(),
    true,
  );
  await page
    .getByLabel('Reason for cash difference', { exact: true })
    .fill('Synthetic five-dollar shortage counted together and accepted');
  await screenshot(page, 'settlement-review');
  await confirm(page, origin, 'Confirm settlement');
  await page.getByRole('heading', { name: 'Settlement recorded', exact: true }).waitFor();
  await page
    .getByRole('heading', { name: 'Settlement recorded', exact: true })
    .scrollIntoViewIfNeeded();
  await screenshot(page, 'settled');
  const view = await get(`/cash/shifts/${shiftId}`),
    drawers = await get('/cash/drawers');
  assert.equal(view.cash.projection.cashBalanceCents, 0);
  assert.equal(view.cash.projection.cardTipsOwedCents, 0);
  assert.equal(view.cash.settlement.cashCapturedCents, cashTotal);
  assert.equal(view.cash.settlement.cardTipsEarnedCents, 3500);
  assert.equal(view.cash.settlement.cardTipsPaidCents, 3500);
  assert.equal(view.cash.settlement.varianceCents, -500);
  assert.equal(view.cash.settlement.declaredCashTipsCents, 1200);
  assert.equal(
    drawers.find((d) => d.id === selectedDrawer).balanceCents,
    10000 + cashTotal - 3500 - 500,
  );
  await page.getByRole('button', { name: 'Back to driver shifts', exact: true }).click();
  await page.getByText('Cash settled — end the driver shift', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Manage DEV Driver One', exact: true }).click();
  await page.getByRole('button', { name: 'End driver shift', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm end of shift', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.equal((await get(`/driver-shifts/${shiftId}`)).status, 'CLOSED');
  assert.deepEqual(errors, []);
  report.checks.push(
    'Manager bank/hand-in and full tip payout stayed separate; lost payout/reload/exact retry;500 shortage explicitly accepted without reducing tips; drawer reconciles to the cent; settled driver clocked out',
  );
  report.cash = {
    shiftId,
    drawerId: selectedDrawer,
    cashTotalCents: cashTotal,
    cardTipsCents: 3500,
    varianceCents: -500,
    endingDrawerCents: 10000 + cashTotal - 4000,
  };
}
