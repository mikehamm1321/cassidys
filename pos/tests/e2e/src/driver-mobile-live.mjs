// Called only by the guarded dispatch fixture after a real grouped departure.
/* global localStorage, document, window */
import assert from 'node:assert/strict';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { allowedDriverBrowserUrl } from './live-guard.mjs';

export async function driverMobileLive({ browser, root, logs, report, numbers, getRun }) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
  });
  await context.route('**/*', (route) =>
    allowedDriverBrowserUrl(route.request().url()) ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const failures = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const origin = 'http://localhost:5177',
    commandPath = `${origin}/v1/dispatch/commands`;
  const shot = async (name) => {
    const path = fileURLToPath(new URL(`driver-mobile-${name}.png`, logs));
    await page.screenshot({ path, fullPage: true });
    report.screenshots.push(path);
  };
  const signIn = async (pin) => {
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
    for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'My run', exact: true }).waitFor();
  };
  const reply = () =>
    page.waitForResponse(
      (response) => response.url() === commandPath && response.request().method() === 'POST',
    );
  try {
    const pairing = execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['hub:pair'], {
      cwd: root,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    const code = /Pairing code (\d{6})/.exec(pairing)?.[1];
    assert.ok(code);
    await page.goto(origin);
    for (const digit of code) await page.getByRole('button', { name: digit, exact: true }).click();
    await page.getByRole('button', { name: 'Pair device', exact: true }).click();
    await signIn('6789');
    await page
      .getByRole('button', { name: `Mark #${numbers[0]} delivered`, exact: true })
      .waitFor();
    assert.equal(
      await page.getByRole('button', { name: 'Return to shop', exact: true }).isDisabled(),
      true,
    );
    assert.ok((await page.getByRole('listitem').first().innerText()).includes(`#${numbers[0]}`));
    const link = page.getByRole('link', { name: 'Navigate in Google Maps', exact: true }).first();
    const url = new URL(await link.getAttribute('href'));
    assert.equal(url.origin, 'https://www.google.com');
    assert.equal(url.searchParams.get('api'), '1');
    assert.ok(url.searchParams.get('destination').includes('Synthetic Street'));
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
    );
    assert.ok((await link.boundingBox()).height >= 56);
    await shot('stops');
    const attempts = [];
    await context.route(commandPath, async (route) => {
      const body = route.request().postDataJSON();
      if (body.type !== 'DELIVER') return route.continue();
      attempts.push({ key: route.request().headers()['idempotency-key'], body });
      if (attempts.length === 1) {
        const result = await route.fetch();
        assert.equal(result.status(), 200);
        await route.abort('failed');
      } else await route.continue();
    });
    await page.getByRole('button', { name: `Mark #${numbers[0]} delivered`, exact: true }).click();
    const confirm = page
      .getByRole('dialog')
      .getByRole('button', { name: 'Confirm delivery', exact: true });
    assert.ok((await confirm.boundingBox()).height >= 56);
    await shot('confirm');
    await confirm.click();
    await page.getByText('Cannot reach the hub. Reconnect and retry.', { exact: true }).waitFor();
    await shot('pending');
    await page.getByRole('button', { name: 'Lock', exact: true }).click();
    await signIn('6790');
    await page.getByText('No active run assigned.', { exact: true }).waitFor();
    assert.equal(
      await page.getByRole('button', { name: 'Retry saved change', exact: true }).count(),
      0,
    );
    assert.equal(await page.getByText(/DEV Dispatch Guest/).count(), 0);
    await page.getByRole('button', { name: 'Lock', exact: true }).click();
    await signIn('6789');
    await page.reload();
    await page.getByRole('button', { name: 'Retry saved change', exact: true }).waitFor();
    const recovered = reply();
    await page.getByRole('button', { name: 'Retry saved change', exact: true }).click();
    assert.equal((await recovered).status(), 200);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    assert.equal((await getRun()).run.version, 2);
    await page.getByRole('button', { name: `Mark #${numbers[1]} delivered`, exact: true }).click();
    const delivered = reply();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Confirm delivery', exact: true })
      .click();
    assert.equal((await delivered).status(), 200);
    await page
      .getByRole('button', { name: `Mark #${numbers[1]} delivered`, exact: true })
      .waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Return to shop', exact: true }).click();
    const returned = reply();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Confirm return', exact: true })
      .click();
    assert.equal((await returned).status(), 200);
    await page.getByText('No active run assigned.', { exact: true }).waitFor();
    assert.equal(await page.getByText(/DEV Dispatch Guest/).count(), 0);
    assert.equal(
      await page.evaluate(
        () =>
          Object.keys(localStorage).filter((key) => key.startsWith('cassidys.driver.pending.'))
            .length,
      ),
      0,
    );
    await shot('returned');
    assert.deepEqual(failures, []);
    report.checks.push(
      '390×844 driver app: scoped own stops, explicit maps link, delivered lost-reply/reload recovery, coworker privacy, explicit return and removal of contacts; no external requests',
    );
  } catch (error) {
    await shot('failure').catch(() => undefined);
    throw error;
  } finally {
    await context.close();
  }
}
