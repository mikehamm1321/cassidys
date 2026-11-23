// UI capture: a picture of every screen and its main states, the before/after record for
// interface work (docs/audits/UI_REVIEW_2026-11.md).
//
//   pnpm --filter @cassidys/test-e2e capture                       (from the workspace root)
//   pnpm --filter @cassidys/test-e2e capture -- --label after --only pos,kds
//
// It needs a development hub that serves the screens (docs/runbooks/try-it.md, "the easy
// way"), seeded with the dev staff, and for the website pictures the ordering service
// (apps/cloud-api) connected to that hub. It signs in with the dev PINs, takes practice
// orders named "UI capture ...", and never closes the day, refunds, or marks anything sold
// out. Run it against a practice database only: it refuses any hub that is not on this PC.
//
// The drivers' and the cook's pictures need their PINs: CAPTURE_DRIVER_PIN and CAPTURE_COOK_PIN
// (the dev ones are in packages/database/seed/dev-drivers.ts). Without them those states are
// listed as skipped.
//
// Options (after `--`):
//   --hub <url>        the hub (default http://localhost:4000)
//   --ordering <url>   the ordering website (default http://localhost:4100; "none" skips it)
//   --out <dir>        where the pictures go (default logs/ui/<today>/<label>)
//   --label <name>     "before", "after", ... (default "run")
//   --only <list>      some of: pos, offline, kds, driver, admin, web
//   --browser <path>   a Chromium or Edge program (default: the installed Microsoft Edge,
//                      as the cashier browser tests use; CAPTURE_BROWSER does the same)
//
// Each state is one step. A step that cannot be reached is written down in index.md with
// the page's text at that moment (<name>.txt) and the run goes on: a missing picture is a
// finding, not a crash. Exit code 1 when any step was not captured.
/* global console, document, URL, window */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : args[at + 1];
};
const HUB = option('hub', 'http://localhost:4000').replace(/\/$/, '');
const ORDERING = option('ordering', 'http://localhost:4100').replace(/\/$/, '');
const LABEL = option('label', 'run');
const TODAY = new Date().toISOString().slice(0, 10);
const OUT = resolve(ROOT, option('out', join('logs', 'ui', TODAY, LABEL)));
const ONLY = option('only', 'pos,offline,kds,driver,admin,web').split(',');
const BROWSER = option('browser', process.env.CAPTURE_BROWSER);
/** The terminal's size (BLUEPRINT §13: 1024 by 768), a wall screen, a phone, a desk. */
const TERMINAL = { width: 1024, height: 768 };
const WALL = { width: 1280, height: 720 };
const PHONE = { width: 390, height: 844 };
const DESK = { width: 1280, height: 800 };
const PINS = { Owner: '1234', Cashier: '2345', Manager: '3456' };

for (const url of [HUB, ...(ORDERING === 'none' ? [] : [ORDERING])]) {
  const host = new URL(url).hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
    console.error(`capture: ${url} is not on this PC. Practice hubs only.`);
    process.exit(2);
  }
}

mkdirSync(OUT, { recursive: true });
/** @type {{ name: string, ok: boolean, note: string, skipped?: boolean, small?: string[] }[]} */
const steps = [];

/** @type {{ what: string, ok: boolean, detail: string }[]} */
const checks = [];
/**
 * A layout check: this control must be wholly on screen at this size, without scrolling.
 * A cashier cannot press what is cut off; a unit test cannot see that, a browser can.
 */
async function mustBeOnScreen(page, what, locator) {
  const view = page.viewportSize() ?? { width: 0, height: 0 };
  const box = await locator
    .first()
    .boundingBox()
    .catch(() => null);
  const ok =
    box !== null &&
    box.x >= 0 &&
    box.y >= 0 &&
    box.x + box.width <= view.width + 0.5 &&
    box.y + box.height <= view.height + 0.5;
  const detail =
    box === null
      ? 'not found'
      : `at ${String(Math.round(box.x))},${String(Math.round(box.y))}, ${String(Math.round(box.width))}x${String(Math.round(box.height))}, in a ${String(view.width)}x${String(view.height)} screen`;
  checks.push({ what, ok, detail });
}

/**
 * Things to tap that are under the project's 56 px (BLUEPRINT §13.1) in either direction, as
 * "name WxH": what is on screen, enabled and not covered by a sheet. A number for the review,
 * not a verdict: the website and the back office are not touch-first.
 */
async function smallTargets(page) {
  return page
    .evaluate(() => {
      const out = [];
      const seen = new Set();
      for (const el of document.querySelectorAll(
        'button, a[href], [role="button"], [role="tab"], select, input',
      )) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth)
          continue;
        if (el.disabled === true) continue;
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (top === null || !(el === top || el.contains(top) || top.contains(el))) continue;
        if (r.width >= 56 && r.height >= 56) continue;
        const name = (el.getAttribute('aria-label') ?? el.textContent ?? el.tagName)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 28);
        const key = `${name} ${Math.round(r.width)}x${Math.round(r.height)}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push(key);
        }
      }
      return out;
    })
    .catch(() => []);
}

/** A state this hub cannot show (no cash drawer set, no driver PIN given): said, not failed. */
class Skip extends Error {}

/** One state: do it, then picture it. A failure is recorded and the run goes on. */
async function step(page, name, note, action) {
  try {
    await backIn(page);
    if (action) await action();
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(OUT, `${name}.png`) });
    steps.push({ name, ok: true, note, small: await smallTargets(page) });
  } catch (error) {
    if (error instanceof Skip) {
      steps.push({ name, ok: true, note: `${note}. Skipped: ${error.message}`, skipped: true });
      return;
    }
    const why = String(error instanceof Error ? error.message : error).split('\n')[0];
    steps.push({ name, ok: false, note: `${note}. NOT CAPTURED: ${why}` });
    const text = await page.evaluate(() => document.body.innerText).catch(() => '(no page text)');
    writeFileSync(join(OUT, `${name}.txt`), `${why}\n\n${text}`);
    await page.screenshot({ path: join(OUT, `${name}.FAILED.png`) }).catch(() => undefined);
    // Whatever sheet the failed step left open must not block the next one.
    for (let i = 0; i < 3; i++) await page.keyboard.press('Escape').catch(() => undefined);
  }
}

/** Who is signed in on each counter page, so a step can sign back in after the idle lock. */
const signedInAs = new WeakMap();
/** The terminal locks after two idle minutes; a long run meets that. Sign in again and go on. */
async function backIn(page) {
  const who = signedInAs.get(page);
  if (who === undefined) return;
  const locked = await page
    .getByRole('heading', { name: 'Sign in' })
    .isVisible()
    .catch(() => false);
  if (locked) await signIn(page, who);
}

function pairingCode() {
  const out = spawnSync('pnpm hub:pair', { cwd: ROOT, shell: true, encoding: 'utf8' });
  const code = /pairing code (\d{6})/i.exec(`${out.stdout}`)?.[1];
  if (out.status !== 0 || code === undefined)
    throw new Error(
      `no pairing code (is the dev database migrated and seeded?)\n${out.stdout}${out.stderr}`,
    );
  return code;
}

/** A browser window of one size, paired with the hub for one screen. */
async function paired(browser, screen, viewport, extra = {}) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, ...extra });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(`${HUB}/${screen}/#pair=${pairingCode()}`);
  return { context, page };
}

const button = (page, name) => page.getByRole('button', { name }).first();
const tap = (page, name) => button(page, name).click();
/** The counter terminal's sign-in: tap the name, tap the PIN, Sign in. */
async function signIn(page, who) {
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  await tap(page, new RegExp(`^${who}`));
  for (const digit of PINS[who])
    await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Sign in' }).waitFor({ state: 'detached' });
  signedInAs.set(page, who);
}
/** The pairing toast covers the header for a few seconds; close it so pictures are clean. */
async function clearToasts(page) {
  for (let i = 0; i < 4; i++) {
    const close = page.getByRole('button', { name: /^(Dismiss|Close notification|✕|×)$/ }).first();
    if ((await close.count()) === 0) break;
    await close.click().catch(() => undefined);
  }
  await page.waitForTimeout(200);
}
/** Back to the main menu from wherever the terminal is (an open draft is discarded). */
const home = async (page) => {
  await page.goto(`${HUB}/pos/`);
  await page.waitForTimeout(800);
  await backIn(page);
  for (let i = 0; i < 4; i++) {
    if (
      await button(page, /^Take an order/)
        .isVisible()
        .catch(() => false)
    )
      return;
    const discard = page.getByRole('button', { name: /^Discard order/ }).first();
    if (await discard.isVisible().catch(() => false)) {
      await discard.click();
      await page.getByRole('button', { name: 'Discard', exact: true }).click();
    } else await page.keyboard.press('Escape');
    await page.waitForTimeout(700);
  }
};

const LONG_NAME = 'UI capture Maximiliana Featherstonehaugh-Montgomery';
const LONG_ADDRESS = '12345 West Beach Street, Apartment 204B, rear building';

/** A beverage with its required flavour: the quickest line to add. */
async function addSoda(page) {
  await tap(page, /^Beverages/);
  await tap(page, /^2 Liter Soda/);
  await page.getByRole('button', { name: 'Coke', exact: true }).click();
  await tap(page, /^Next/);
}
async function addBreadSticks(page) {
  await tap(page, /^Appetizers/);
  await page.locator('button.ui-tile', { hasText: 'Bread Sticks' }).first().click();
  const next = button(page, /^Next/);
  if (await next.isVisible().catch(() => false)) await next.click().catch(() => undefined);
}

async function capturePos(browser) {
  const { context, page } = await paired(browser, 'pos', TERMINAL);
  await step(page, 'pos-01-sign-in', 'Counter terminal: sign in (just paired)', async () => {
    await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  });
  await mustBeOnScreen(
    page,
    'Sign in: the Sign in button under the PIN pad',
    page.getByRole('button', { name: 'Sign in', exact: true }),
  );
  await step(page, 'pos-02-time-clock', 'Sign-in screen: the time clock', async () => {
    await tap(page, /^Time clock/);
  });
  await page.goto(`${HUB}/pos/`);
  await step(page, 'pos-03-home', 'Main menu, cashier', async () => {
    await signIn(page, 'Cashier');
    await clearToasts(page);
  });
  await step(page, 'pos-04-order-type', 'Order type: where an order starts', async () => {
    await tap(page, /^Take an order/);
  });
  await step(
    page,
    'pos-05-order-entry-empty',
    'Order entry: nothing on the ticket yet',
    async () => {
      await tap(page, /^Pizza/);
    },
  );
  await step(page, 'pos-06-pizza-builder', 'Pizza builder: a Large, nothing added', async () => {
    await page
      .getByRole('button', { name: /^Large\b/ })
      .first()
      .click();
  });
  await step(
    page,
    'pos-07-pizza-every-modifier',
    'Pizza builder: many toppings (long content)',
    async () => {
      // The first dozen ingredient tiles: enough to make the ticket line long.
      const tiles = page.getByRole('region', { name: 'Ingredients' }).getByRole('button');
      const count = Math.min(await tiles.count(), 14);
      for (let i = 0; i < count; i++) {
        const name = (
          await tiles
            .nth(i)
            .innerText()
            .catch(() => '')
        ).trim();
        if (/^More|sold out|^No /i.test(name)) continue;
        await tiles
          .nth(i)
          .click({ timeout: 1000 })
          .catch(() => undefined);
      }
    },
  );
  await step(page, 'pos-08-ticket-one-pizza', 'Ticket: one pizza with many changes', async () => {
    await tap(page, /^(Next|Done)/);
  });
  await step(
    page,
    'pos-09-ticket-12-items',
    'Ticket: 12 lines (does it scroll, is the total visible)',
    async () => {
      for (let i = 0; i < 6; i++) await addSoda(page);
      for (let i = 0; i < 5; i++) await addBreadSticks(page);
    },
  );
  await mustBeOnScreen(
    page,
    'Order entry with the quantity stepper showing: Finish & pay',
    page.getByRole('button', { name: /^Finish & pay/ }),
  );
  await step(page, 'pos-10-customer-search', 'Customer sheet: search by phone', async () => {
    await tap(page, 'Add customer');
    await page.locator('input').first().fill('8315550142');
    await page.waitForTimeout(1500);
  });
  await step(
    page,
    'pos-11-customer-form-long',
    'Customer form: a long name and address',
    async () => {
      const use = button(page, `Use ${LONG_NAME}`);
      if ((await use.count()) > 0) return;
      await tap(page, 'New customer');
      await page.getByLabel('Customer name').fill(LONG_NAME);
      await tap(page, 'Add phone');
      await page.getByLabel('Phone 1', { exact: true }).first().fill('8315550142');
      const addAddress = button(page, /^Add address/);
      if ((await addAddress.count()) > 0) {
        await addAddress.click();
        await page.getByLabel('Street address').first().fill(LONG_ADDRESS);
        await page.getByLabel('City').first().fill('Watsonville');
        await page.getByLabel('State').first().fill('CA');
        await page.getByLabel('ZIP').first().fill('95076');
      }
    },
  );
  await step(
    page,
    'pos-12-ticket-long-customer',
    'Ticket: the long customer attached',
    async () => {
      const use = button(page, `Use ${LONG_NAME}`);
      if ((await use.count()) > 0) await use.click();
      else {
        await tap(page, 'Save profile');
        await page.waitForTimeout(1500);
        await tap(page, 'Use this customer');
      }
      await page.waitForTimeout(1500);
    },
  );
  await step(page, 'pos-13-sold-out-sheet', 'Sold out (86) sheet: Items', async () => {
    await page.getByRole('button', { name: 'Sold out items (86)' }).click();
  });
  await step(page, 'pos-14-sold-out-sizes', 'Sold out sheet: Sizes', async () => {
    await page
      .getByRole('tab', { name: /^Sizes/ })
      .or(button(page, /^Sizes/))
      .first()
      .click();
  });
  await step(page, 'pos-15-sold-out-toppings', 'Sold out sheet: Toppings', async () => {
    await page
      .getByRole('tab', { name: /^Toppings/ })
      .or(button(page, /^Toppings/))
      .first()
      .click();
  });
  await page.keyboard.press('Escape');
  await step(
    page,
    'pos-16-finish-order-step',
    'Finish & pay: what the order still needs',
    async () => {
      await tap(page, /^Finish & pay/);
      await page.waitForTimeout(800);
    },
  );
  await step(page, 'pos-17-finish-pay-sheet', 'Finish & pay: Cash, Credit or On hold', async () => {
    const pickup = page
      .getByRole('dialog')
      .getByRole('button', { name: /^Pickup/ })
      .first();
    if ((await pickup.count()) > 0) await pickup.click();
    const go = page
      .getByRole('dialog')
      .getByRole('button', { name: /^(Continue|Next)/ })
      .first();
    if ((await go.count()) > 0) await go.click().catch(() => undefined);
    await page.getByRole('dialog', { name: 'Finish & pay' }).waitFor();
  });
  await step(
    page,
    'pos-18-finish-pay-on-hold',
    'Finish & pay: On hold chosen (selected state)',
    async () => {
      await page
        .getByRole('group', { name: 'How it is paid' })
        .getByRole('button', { name: /^On hold/ })
        .click();
    },
  );
  await step(page, 'pos-19-order-sent', 'After Done: back to a new order, the toast', async () => {
    await page
      .getByRole('dialog', { name: 'Finish & pay' })
      .getByRole('button', { name: /^Done/ })
      .click();
    await page.waitForTimeout(1500);
  });
  // A second, small order paid in cash, for the paid states.
  await step(
    page,
    'pos-20-finish-pay-cash',
    'Finish & pay: Cash chosen on a small order',
    async () => {
      await home(page);
      await tap(page, /^Take an order/);
      await addSoda(page);
      await tap(page, /^Finish & pay/);
      await page.waitForTimeout(800);
      const pickup = page
        .getByRole('dialog')
        .getByRole('button', { name: /^Pickup/ })
        .first();
      if ((await pickup.count()) > 0) await pickup.click();
      // A pickup needs a name: the customer made earlier in this run.
      const lookup = page.getByRole('dialog', { name: 'Customer' }).getByLabel('Phone lookup');
      const asked = await lookup
        .waitFor({ timeout: 2500 })
        .then(() => true)
        .catch(() => false);
      if (asked) {
        await lookup.fill('8315550142');
        await page.getByRole('button', { name: `Use ${LONG_NAME}` }).click();
        await page.waitForTimeout(1500);
      }
      await page.getByRole('dialog', { name: 'Finish & pay' }).waitFor();
      await page
        .getByRole('group', { name: 'How it is paid' })
        .getByRole('button', { name: /^Cash/ })
        .click();
    },
  );
  await step(page, 'pos-21-paid-change-due', 'Paid: recorded, change due', async () => {
    await page
      .getByRole('dialog', { name: 'Finish & pay' })
      .getByRole('button', { name: /^Done/ })
      .click();
    await page.waitForTimeout(1500);
  });
  await step(page, 'pos-22-orders-board', 'Orders board (F9): open orders', async () => {
    await home(page);
    await tap(page, /^Open orders/);
    await page.getByRole('list', { name: 'Orders' }).waitFor();
  });
  await step(page, 'pos-23-board-order-sheet', 'Orders board: one order open', async () => {
    await page.getByRole('list', { name: 'Orders' }).getByRole('button').first().click();
    await page.getByRole('dialog').waitFor();
  });
  await page.keyboard.press('Escape');
  await step(page, 'pos-24-board-done', 'Orders board: Done filter', async () => {
    await page.getByRole('button', { name: 'Done', exact: true }).click();
  });
  await step(page, 'pos-25-board-all', 'Orders board: every order (a full board)', async () => {
    await page.getByRole('button', { name: 'All', exact: true }).first().click();
  });
  await step(page, 'pos-26-pay-sheet', 'Pay sheet on an unpaid sent order', async () => {
    await tap(page, 'Open');
    const unpaid = page
      .getByRole('list', { name: 'Orders' })
      .getByRole('button', { name: /unpaid/i })
      .first();
    await unpaid.click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^Edit order/ })
      .click();
    await tap(page, /^Pay\b/);
    await page.getByRole('dialog', { name: /^Payment/ }).waitFor();
    await page.waitForTimeout(800);
  });
  await page.keyboard.press('Escape');
  await step(page, 'pos-30-my-shifts', 'My shifts', async () => {
    await home(page);
    await tap(page, /^My shifts/);
    await page.waitForTimeout(800);
  });
  await step(
    page,
    'pos-31-home-manager',
    'Main menu, manager (what a manager sees more of)',
    async () => {
      await home(page);
      await tap(page, /^Sign out/);
      signedInAs.delete(page);
      await signIn(page, 'Manager');
      await page.waitForTimeout(600);
    },
  );
  await step(page, 'pos-27-dispatch', 'Dispatch board (F3)', async () => {
    await home(page);
    await tap(page, /^Dispatch/);
    await page.waitForTimeout(1200);
  });
  await mustBeOnScreen(
    page,
    'Header as a manager (Orders and My shifts both showing): Sign out',
    page.getByRole('button', { name: 'Sign out' }),
  );
  await step(page, 'pos-28-driver-shifts', 'Driver shifts (F4)', async () => {
    await home(page);
    await tap(page, /^Driver shifts/);
    await page.waitForTimeout(800);
  });
  await step(page, 'pos-29-print-manager', 'Print manager (F10): queue and printers', async () => {
    await home(page);
    await tap(page, /^Print manager/);
    await page.waitForTimeout(800);
  });
  await step(page, 'pos-32-no-sale', 'No sale (the register drawer) on the main menu', async () => {
    await home(page);
    const noSale = button(page, /^No sale/);
    if (!(await noSale.isVisible().catch(() => false)))
      throw new Skip(
        'no cash drawer is set for this terminal (Print manager), so No sale is not shown',
      );
    await noSale.click();
    await page.waitForTimeout(800);
  });
  await context.close();
}

/** The same terminal with the hub away: what a cashier sees and can still do. */
async function captureOffline(browser) {
  const { context, page } = await paired(browser, 'pos', TERMINAL);
  await signIn(page, 'Cashier');
  await clearToasts(page);
  await tap(page, /^Take an order/);
  await addSoda(page);
  await page.waitForTimeout(800);
  // The hub goes away: every call to it fails, as when its PC is off.
  await context.route('**/v1/**', (route) => route.abort('connectionrefused'));
  await step(
    page,
    'offline-01-order-entry',
    'Hub away: an item added (queued; no price from the hub)',
    async () => {
      await addBreadSticks(page);
      await page.waitForTimeout(6000);
    },
  );
  await step(
    page,
    'offline-02-finish-pay',
    'Hub away: Finish & pay on an order with changes waiting',
    async () => {
      await tap(page, /^Finish & pay/);
      await page.waitForTimeout(1500);
    },
  );
  await step(page, 'offline-04-board', 'Hub away: the Orders board', async () => {
    for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
    await page.keyboard.press('F9');
    await page.waitForTimeout(3000);
  });
  await context.unroute('**/v1/**');
  await step(page, 'offline-05-hub-back', 'Hub back: the queue drains', async () => {
    await page.waitForTimeout(12000);
  });
  await context.close();
}

async function captureKds(browser) {
  const { context, page } = await paired(browser, 'kds', WALL);
  await step(page, 'kds-01-first-screen', 'Kitchen screen: as it opens (paired)', async () => {
    await page.waitForTimeout(1500);
  });
  await step(
    page,
    'kds-02-tickets',
    'Kitchen screen: tickets (age, modified, cancelled if any)',
    async () => {
      const station = page
        .getByRole('button', { name: /^(Make line|Appetizers|All stations)/ })
        .first();
      if ((await station.count()) > 0) await station.click().catch(() => undefined);
      const pin = process.env.CAPTURE_COOK_PIN ?? '';
      if (pin === '') throw new Skip('no cook PIN given (CAPTURE_COOK_PIN)');
      for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByRole('heading', { name: 'Sign in' }).waitFor({ state: 'detached' });
      await page.waitForTimeout(2500);
    },
  );
  await context.close();
}

async function captureDriver(browser) {
  const { context, page } = await paired(browser, 'driver', PHONE, {
    isMobile: true,
    hasTouch: true,
  });
  await step(page, 'driver-01-sign-in', "Driver's phone: sign in", async () => {
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  });
  await step(page, 'driver-02-my-run', "Driver's phone: My run", async () => {
    const pin = process.env.CAPTURE_DRIVER_PIN ?? '';
    if (pin === '') throw new Skip('no driver PIN given (CAPTURE_DRIVER_PIN)');
    const name = page.getByRole('button', { name: /^Driver A/ }).first();
    if ((await name.count()) > 0) await name.click();
    for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'My run', exact: true }).waitFor();
    await page.waitForTimeout(1200);
  });
  await context.close();
}

async function captureAdmin(browser) {
  const { context, page } = await paired(browser, 'admin', DESK);
  await step(page, 'admin-01-sign-in', 'Back office: sign in', async () => {
    await page.waitForTimeout(1200);
  });
  await step(page, 'admin-02-first-screen', 'Back office: first screen as the owner', async () => {
    await page
      .locator('input[type="password"], input[inputmode="numeric"]')
      .first()
      .fill(PINS.Owner);
    await page.getByRole('button', { name: /^Sign in/ }).click();
    await page.getByRole('button', { name: 'Sign out' }).waitFor();
    await page.waitForTimeout(1200);
  });
  const tabs = [
    'Reports',
    'Daily close',
    'Card settlement',
    'Editor',
    'Changes',
    'Versions',
    'Schedule',
    'Time clock',
    'Pay rates',
    'Staff',
    'Customers',
    'Loyalty',
    'AI calls',
    'Settings',
    'Activity',
    'Support',
  ];
  let n = 3;
  for (const tab of tabs) {
    const name = `admin-${String(n++).padStart(2, '0')}-${tab.toLowerCase().replace(/\s+/g, '-')}`;
    await step(page, name, `Back office: ${tab}`, async () => {
      await page.getByRole('navigation').getByText(tab, { exact: true }).first().click();
      await page.waitForTimeout(1300);
    });
  }
  await context.close();
}

async function captureWeb(browser) {
  for (const [label, viewport, extra] of [
    ['phone', PHONE, { isMobile: true, hasTouch: true }],
    ['desktop', DESK, {}],
  ]) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, ...extra });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await step(page, `web-${label}-01-landing`, `Website, ${label}: landing`, async () => {
      await page.goto(`${ORDERING}/`);
      await page.waitForTimeout(1500);
    });
    await step(page, `web-${label}-02-pizza`, `Website, ${label}: a pizza opened`, async () => {
      await page
        .getByRole('button', { name: /Cheese Pizza/ })
        .first()
        .click();
      await page.waitForTimeout(800);
    });
    await step(
      page,
      `web-${label}-03-cart`,
      `Website, ${label}: the cart with one pizza`,
      async () => {
        // D-9: no size is chosen until the customer taps one.
        await page
          .getByRole('radio', { name: /^Large/ })
          .first()
          .check({ force: true });
        await page.getByRole('button', { name: /^Add to order/ }).click();
        await page.waitForTimeout(800);
        const cart = page
          .getByRole('button', { name: /(View order|Your order|Cart|Checkout)/ })
          .first();
        if ((await cart.count()) > 0) await cart.click();
        await page.waitForTimeout(800);
      },
    );
    await step(
      page,
      `web-${label}-04-details`,
      `Website, ${label}: pickup details under the cart`,
      async () => {
        await page.getByLabel('Name for the order').scrollIntoViewIfNeeded();
        await page.waitForTimeout(400);
      },
    );
    await context.close();
  }
}

const browser = await chromium.launch(
  BROWSER === undefined ? { channel: 'msedge' } : { executablePath: BROWSER },
);
try {
  if (ONLY.includes('pos')) await capturePos(browser);
  if (ONLY.includes('offline')) await captureOffline(browser);
  if (ONLY.includes('kds')) await captureKds(browser);
  if (ONLY.includes('driver')) await captureDriver(browser);
  if (ONLY.includes('admin')) await captureAdmin(browser);
  if (ONLY.includes('web') && ORDERING !== 'none') await captureWeb(browser);
} finally {
  await browser.close();
}

const missed = steps.filter((s) => !s.ok);
writeFileSync(
  join(OUT, 'index.md'),
  [
    `# UI capture: ${LABEL} (${TODAY})`,
    '',
    `Hub ${HUB}. ${String(steps.length - missed.length)} of ${String(steps.length)} states captured.`,
    '',
    '| Picture | What it shows | Targets under 56 px |',
    '|---|---|---|',
    ...steps.map(
      (s) =>
        `| ${s.ok && s.skipped !== true ? `${s.name}.png` : `(${s.name})`} | ${s.note} | ${
          s.small === undefined || s.small.length === 0
            ? ''
            : `${String(s.small.length)}: ${s.small.slice(0, 6).join('; ')}${s.small.length > 6 ? '; …' : ''}`
        } |`,
    ),
    '',
    '## Layout checks (must be wholly on screen without scrolling)',
    '',
    ...checks.map((c) => `- ${c.ok ? 'ok' : '**FAILED**'}: ${c.what} (${c.detail})`),
    '',
  ].join('\n'),
);
const offScreen = checks.filter((c) => !c.ok);
console.log(
  `capture: ${String(steps.length - missed.length)} of ${String(steps.length)} states in ${OUT}`,
);
for (const s of missed)
  console.log(`  missed ${s.name}: ${s.note.split('NOT CAPTURED: ')[1] ?? ''}`);
for (const c of checks)
  console.log(`  layout ${c.ok ? 'ok    ' : 'FAILED'} ${c.what} (${c.detail})`);
process.exit(missed.length === 0 && offScreen.length === 0 ? 0 : 1);
