import type { Locator, Page } from 'playwright-core';
import { dailyCloseCorrection } from './daily-close';
import { dailyCloseFinal } from './daily-close-final';

/** What a scenario gets: where the POS and hub are, and how to get in. */
export interface Cashier {
  pos: string;
  hub: string;
  admin: string;
  pairingCode: string;
  pin: string;
  /** Random-tap run: seed and number of taps. */
  seed: number;
  taps: number;
}
export interface Scenario {
  name: string;
  run: (page: Page, c: Cashier) => Promise<void>;
}

// ---- the cashier's hands ----------------------------------------------------------

const ticket = (page: Page) => page.getByRole('complementary', { name: 'Ticket' });
const builder = (page: Page) => page.getByRole('region', { name: 'Pizza builder' });

/** Retry a check until it passes or time runs out (the hub prices asynchronously). */
async function eventually(check: () => Promise<void>, ms = 6000): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

function expectEqual<T>(actual: T, expected: T, what: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/** The ticket rows as the cashier reads them, one line of text each. */
async function rows(page: Page): Promise<string[]> {
  const texts = await ticket(page).locator('ol.pos-ticket-lines > li').allInnerTexts();
  return texts
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter((t) => t !== 'Nothing on the ticket yet.');
}

async function expectRows(page: Page, expected: RegExp[]): Promise<void> {
  await eventually(async () => {
    const now = await rows(page);
    if (now.length !== expected.length || !expected.every((re, i) => re.test(now[i] ?? '')))
      throw new Error(`ticket rows ${JSON.stringify(now)} do not match ${String(expected)}`);
  });
}

async function subtotal(page: Page): Promise<string> {
  const row = ticket(page).locator('.pos-ticket-row', { hasText: 'Subtotal' });
  return (await row.innerText()).replace(/\s+/g, ' ').replace('Subtotal', '').trim();
}

/** Tap a name, then type the PIN on the keyboard, as most cashiers will. */
async function signIn(page: Page, c: Cashier): Promise<void> {
  await page.goto(c.pos);
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  await page.getByRole('button', { name: 'Cashier (dev)' }).click();
  await page.keyboard.type(c.pin, { delay: 30 });
  await page.keyboard.press('Enter');
  // A terminal comes back to its open order; a scenario always starts from a new one.
  const start = page.getByRole('heading', { name: 'Start a new order' });
  const send = page.getByRole('button', { name: /^Finish & pay/ });
  const finishEditing = page.getByRole('button', { name: 'Done', exact: true });
  await start.or(send).or(finishEditing).first().waitFor();
  // Restoring a submitted/paid ticket offers Done, not Discard. Leave it intact
  // and start a fresh scenario through the ordinary board navigation.
  if (await finishEditing.isVisible()) {
    await finishEditing.click();
    const newOrder = page.getByRole('button', { name: 'New order', exact: true });
    await start.or(newOrder).first().waitFor();
    if (await newOrder.isVisible()) await newOrder.click();
  }
  if (await send.isVisible()) await discard(page);
  await start.waitFor();
}

async function discard(page: Page): Promise<void> {
  // SP-1 layout: the order's buttons sit in the action corner, not under the ticket.
  await page
    .getByRole('group', { name: 'Order actions' })
    .getByRole('button', { name: /^Discard order/ })
    .click();
  const confirm = page.getByRole('dialog', { name: 'Discard the whole order?' });
  if (await confirm.isVisible().catch(() => false))
    await confirm.getByRole('button', { name: 'Discard' }).click();
  else {
    await page.waitForTimeout(300);
    if (await confirm.isVisible()) await confirm.getByRole('button', { name: 'Discard' }).click();
  }
  await page.getByRole('heading', { name: 'Start a new order' }).waitFor();
}

/** The regular (not pan) tile of a size. */
function size(page: Page, name: string): Locator {
  return builder(page)
    .getByRole('button', { name: new RegExp(`^${name}(?! Pan)\\b`) })
    .first();
}
const tap = (scope: Locator | Page, name: RegExp) =>
  scope.getByRole('button', { name }).first().click();

/** The pizza's own buttons in the action corner: Cancel, Minus, Extra, Split, Note, −, +, Next. */
const pizzaActions = (page: Page) => builder(page).getByRole('group', { name: 'Pizza actions' });

/** An ingredient, turning the grid's pages (More) until it shows, as a cashier would. */
async function tapPaged(
  page: Page,
  bandName: 'Ingredients' | 'Specialties',
  name: RegExp,
): Promise<void> {
  const band = builder(page).getByRole('region', { name: bandName });
  const more = new RegExp(`^More ${bandName.toLowerCase()}`);
  for (let turn = 0; turn < 6; turn += 1) {
    const button = band.getByRole('button', { name }).first();
    if ((await button.count()) > 0) return button.click();
    await band.getByRole('button', { name: more }).click();
  }
  throw new Error(`no ${String(name)} on any page of ${bandName}`);
}
const tapIngredient = (page: Page, name: RegExp) => tapPaged(page, 'Ingredients', name);

/**
 * Wave 17: the one "Finish & pay" button, then how it is paid on its sheet and Done (which
 * sends the order). The sheet's own X would go back to the order with nothing sent.
 */
async function finishAndPay(page: Page, how: 'Cash' | 'Credit' | 'On hold'): Promise<Locator> {
  await page
    .getByRole('group', { name: 'Order actions' })
    .getByRole('button', { name: /^Finish & pay/ })
    .click();
  const sheet = page.getByRole('dialog', { name: 'Finish & pay' });
  await sheet
    .getByRole('group', { name: 'How it is paid' })
    .getByRole('button', { name: new RegExp(`^${how}`) })
    .click();
  await sheet.getByRole('button', { name: /^Done/ }).click();
  return sheet;
}

async function done(page: Page): Promise<void> {
  const button = pizzaActions(page).getByRole('button', { name: /^Next/ });
  await eventually(async () => {
    if (!(await button.isEnabled())) throw new Error('Next is not enabled');
  });
  await button.click();
  await eventually(async () => {
    if (
      (await ticket(page)
        .getByLabel(/^Being (added|changed)/)
        .count()) > 0
    )
      throw new Error('the pizza is still being built');
  });
}

// ---- scenarios -------------------------------------------------------------------

/** A fresh browser: pair by typing the code on the keyboard, then sign in. */
const pair: Scenario = {
  name: 'pair',
  async run(page, c) {
    await page.goto(c.pos);
    await page.getByRole('heading', { name: 'Pair this terminal with the hub' }).waitFor();
    await page.keyboard.type(c.pairingCode, { delay: 30 });
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: 'Sign in' }).waitFor();
    await signIn(page, c);
  },
};

/** SP-1 flow: Pizza → Large → Combination → Ham → two of them → Done, then send it. */
const pizzaFlow: Scenario = {
  name: 'pizza-flow',
  async run(page, c) {
    await signIn(page, c);
    await page.getByRole('button', { name: 'Start a pickup order: Pizza' }).click();
    await size(page, 'Large').click();
    await tap(builder(page).getByRole('region', { name: 'Specialties' }), /^Combination/);
    await tap(builder(page).getByRole('region', { name: 'Ingredients' }), /^Ham\b/);
    await expectRows(page, [/^1 × Large Combination .*Ham.*\$37\.39$/]);
    // Two of them: the line shows the line total, and the subtotal agrees.
    await pizzaActions(page)
      .getByRole('button', { name: /^One more/ })
      .click();
    await expectRows(page, [/^2 × Large Combination .*Ham.*\$74\.78$/]);
    await done(page);
    await expectRows(page, [/^2 × Large Combination .*Ham.*\$74\.78$/]);
    await eventually(async () => {
      expectEqual(await subtotal(page), '$74.78', 'subtotal');
    });
    await finishAndPay(page, 'On hold');
    await page.getByRole('heading', { name: 'Start a new order' }).waitFor();
  },
};

/** Half Hawaiian with pepperoni, half Combination; the dearer half prices it. */
const halves: Scenario = {
  name: 'half-and-half',
  async run(page, c) {
    await signIn(page, c);
    await page.getByRole('button', { name: 'Start a pickup order: Pizza' }).click();
    await size(page, 'Medium').click();
    // As SP-1: Split, then how to split it.
    await pizzaActions(page)
      .getByRole('button', { name: /^Split/ })
      .click();
    await tap(builder(page), /^Halves$/);
    await tap(builder(page), /^Left half/);
    await tapPaged(page, 'Specialties', /^Hawaiian/);
    await tap(builder(page).getByRole('region', { name: 'Ingredients' }), /^Pepperoni\b/);
    await tap(builder(page), /^Right half/);
    await tap(builder(page), /^Combination/);
    await expectRows(page, [
      /^1 × Medium ½ Hawaiian \/ ½ Combination .*Pepperoni \(left\).*\$26\.79$/,
    ]);
    await done(page);
    await discard(page);
  },
};

/** Change a pizza already on the ticket: it changes in its own line, never twice. */
const editInPlace: Scenario = {
  name: 'edit-in-place',
  async run(page, c) {
    await signIn(page, c);
    await page.getByRole('button', { name: 'Start a pickup order: Pizza' }).click();
    await size(page, 'Large').click();
    await done(page);
    await expectRows(page, [/^1 × Large Cheese Pizza/]);
    // A tap on a pizza line opens its builder in the centre (no sheet, no "Edit pizza").
    await tap(ticket(page), /Large Cheese Pizza/);
    await size(page, 'Extra Large').click();
    await eventually(async () => {
      const now = await rows(page);
      expectEqual(now.length, 1, `rows while editing ${JSON.stringify(now)}`);
      if (!(now[0] ?? '').startsWith('1 × Extra Large Cheese Pizza'))
        throw new Error(`edited row reads ${now[0] ?? ''}`);
    });
    await done(page);
    await expectRows(page, [/^1 × Extra Large Cheese Pizza .*\$26\.69$/]);
    await discard(page);
  },
};

/** The time clock on the sign-in screen: PIN by keyboard, clock in, take a meal, clock out. */
const timeClock: Scenario = {
  name: 'time-clock',
  async run(page, c) {
    await page.goto(c.pos);
    await page.getByRole('heading', { name: 'Sign in' }).waitFor();
    const punch = async (button: string, toast: RegExp) => {
      await page.getByRole('button', { name: 'Time clock', exact: true }).click();
      const panel = page.getByRole('region', { name: 'Clock in or out' });
      await panel.waitFor();
      await page.keyboard.type(c.pin, { delay: 30 });
      await page.keyboard.press('Enter');
      await panel.getByRole('button', { name: button, exact: true }).click();
      await page.getByText(toast).first().waitFor();
      await page.getByRole('heading', { name: 'Sign in' }).waitFor();
    };
    await punch('Clock in', /Clocked in, Cashier \(dev\)/);
    await punch('Start meal break', /Meal break started/);
    await punch('End break', /Break ended/);
    await punch('Clock out', /Clocked out, Cashier \(dev\)/);
    // A punch never signs anyone in.
    const token = await page.evaluate(() => sessionStorage.getItem('cassidys.pos.staffToken'));
    if (token !== null) throw new Error('the time clock left a staff session behind');
  },
};

/** A drink with a required flavour cannot go on without one; names carry no "Regular". */
const requiredChoice: Scenario = {
  name: 'required-choice',
  async run(page, c) {
    await signIn(page, c);
    await page.getByRole('button', { name: 'Start a pickup order: Beverages' }).click();
    await tap(page, /^2 Liter Soda/);
    const panel = page.getByRole('region', { name: '2 Liter Soda' });
    const add = panel.getByRole('button', { name: /^Next/ });
    if (await add.isEnabled()) throw new Error('Next was enabled with no flavour chosen');
    await tap(panel, /^Root Beer/);
    await add.click();
    await expectRows(page, [/^1 × 2 Liter Soda Root Beer \$4\.99$/]);
    await discard(page);
  },
};

/**
 * Owner, 2026-11-09: a forced choice comes first and alone (SP-1); the Pizza Sandwich
 * asks chips or salad, then shows its toppings (up to three).
 */
const forcedSandwich: Scenario = {
  name: 'forced-sandwich',
  async run(page, c) {
    await signIn(page, c);
    await page.getByRole('button', { name: 'Start a pickup order: Sandwiches' }).click();
    await tap(page, /^Pizza Sandwich/);
    const panel = page.getByRole('region', { name: 'Pizza Sandwich' });
    const forced = panel.getByRole('region', { name: 'Forced choice: Side' });
    await forced.waitFor();
    const shown = await forced.getByRole('button').allInnerTexts();
    expectEqual(
      shown.map((t) => t.replace(/\s+/g, ' ').trim()).join('|'),
      'Chips|Side green salad',
      'forced choices',
    );
    await tap(forced, /^Chips/);
    const choices = panel.getByRole('region', { name: 'Choices' });
    for (const topping of [/^Pepperoni/, /^Ham$/, /^Mushroom/]) await tap(choices, topping);
    await panel.getByRole('button', { name: /^Next/ }).click();
    await expectRows(page, [/^1 × Pizza Sandwich .*Chips.*\$9\.89$/]);
    await discard(page);
  },
};

/** Removing and doubling toppings: each kitchen word once. */
const kitchenWords: Scenario = {
  name: 'kitchen-words',
  async run(page, c) {
    await signIn(page, c);
    await page.getByRole('button', { name: 'Start a pickup order: Pizza' }).click();
    await size(page, 'Large').click();
    await tap(builder(page).getByRole('region', { name: 'Specialties' }), /^Combination/);
    await tapIngredient(page, /^White Onion\b/);
    // As SP-1: Extra mode, then the topping, for light, extra, on the side or a half.
    await pizzaActions(page)
      .getByRole('button', { name: /^Extra/ })
      .click();
    await builder(page).getByRole('button', { name: 'More for Pepperoni' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Extra', exact: true }).click();
    await done(page);
    await expectRows(page, [/^1 × Large Combination .*XTRA Pepperoni.*NO DICED ONION.*\$37\.39$/]);
    const text = (await rows(page)).join(' ');
    if (/no NO|extra XTRA/i.test(text.replace(/NO DICED/, ''))) throw new Error(`doubled: ${text}`);
    // Q-43: regular crust is assumed; only Pan is written on the ticket.
    if (/regular/i.test(text)) throw new Error(`regular crust on the ticket: ${text}`);
    await discard(page);

    await page.getByRole('button', { name: 'Start a pickup order: Pizza' }).click();
    await tap(builder(page), /^Large Pan\b/);
    await tap(builder(page).getByRole('region', { name: 'Ingredients' }), /^Pepperoni\b/);
    await done(page);
    await expectRows(page, [/^1 × Large .*PAN.*Pepperoni/]);
    await discard(page);
  },
};

/**
 * Finish & pay: Done sends the order once and records its payment once. Cash with change
 * shows the hub's change and accepts Enter at once; Enter only goes on, it never records a
 * second payment.
 */
const recordedPayment: Scenario = {
  name: 'recorded-payment',
  async run(page, c) {
    await signIn(page, c);
    let records = 0;
    let submits = 0;
    let fires = 0;
    page.on('request', (request) => {
      if (request.method() !== 'POST') return;
      const path = new URL(request.url()).pathname;
      if (path === '/v1/tenders') records += 1;
      if (/^\/v1\/orders\/[^/]+\/submit$/.test(path)) submits += 1;
      if (/^\/v1\/orders\/[^/]+\/fulfillment$/.test(path)) fires += 1;
    });
    for (const [index, method] of (['Cash', 'Credit'] as const).entries()) {
      await page.getByRole('button', { name: 'Start a pickup order: Pizza' }).click();
      await size(page, 'Large').click();
      await done(page);
      // X first: back to the order, nothing sent.
      await page
        .getByRole('group', { name: 'Order actions' })
        .getByRole('button', { name: /^Finish & pay/ })
        .click();
      const sheet = page.getByRole('dialog', { name: 'Finish & pay' });
      await sheet.getByRole('button', { name: /Close/ }).first().click();
      await sheet.waitFor({ state: 'hidden' });
      expectEqual(submits, index, 'X on Finish & pay sends nothing');
      if (method === 'Cash') {
        // Hand over more than the total: the pad's next bill up (never the exact total).
        await page
          .getByRole('group', { name: 'Order actions' })
          .getByRole('button', { name: /^Finish & pay/ })
          .click();
        await sheet
          .getByRole('group', { name: 'How it is paid' })
          .getByRole('button', { name: /^Cash/ })
          .click();
        await sheet
          .getByRole('group', { name: 'Quick amounts' })
          .getByRole('button')
          .nth(1)
          .click();
        await sheet.getByRole('button', { name: /^Done/ }).click();
        await sheet.getByText(/Change due/).waitFor();
        await sheet.getByText('Paid in cash. Recorded.', { exact: false }).waitFor();
        await page.keyboard.press('Enter');
      } else {
        await finishAndPay(page, 'Credit');
      }
      await sheet.waitFor({ state: 'hidden' });
      await page.getByRole('heading', { name: 'Start a new order' }).waitFor();
      expectEqual(records, index + 1, 'one record per payment; Enter only goes on');
      expectEqual(submits, index + 1, 'the order is sent once');
      expectEqual(fires, index + 1, 'the kitchen tickets are queued once');
    }
  },
};

// ---- random taps -------------------------------------------------------------------

/** Small, fast, seeded random numbers (mulberry32), so a failing run can be replayed. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * In-page helpers, sent as plain script text: the test runner's compiler adds helpers to
 * functions (`__name`) that do not exist inside the page.
 *
 * __cashierButtons(): the visible, enabled buttons a person could tap now (inside an open
 * sheet only, as the sheet covers the rest), with their labels.
 * __cashierAddsUp(): the ticket must always add up. With every line priced, the subtotal
 * is the sum of the line prices, and at most one pizza is being built.
 */
const PAGE_HELPERS = `
window.__cashierButtons = function () {
  var open = document.querySelector('dialog[open]');
  var scope = open || document;
  return Array.prototype.filter.call(scope.querySelectorAll('button'), function (b) {
    var r = b.getBoundingClientRect();
    return !b.disabled && r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
  });
};
window.__cashierAddsUp = function () {
  var aside = document.querySelector('[aria-label="Ticket"]');
  if (!aside) return 'skip';
  var drafts = aside.querySelectorAll('[aria-label^="Being "]').length;
  if (drafts > 1) return drafts + ' pizzas being built at once';
  // A line being changed still counts at its old price until Done: nothing to add up yet.
  if (aside.querySelector('[aria-label^="Being changed"]')) return 'skip';
  function cents(text) { return Math.round(Number(text.replace(/[^0-9.-]/g, '')) * 100); }
  var lines = aside.querySelectorAll('ol.pos-ticket-lines > li:not([aria-label])');
  var prices = Array.prototype.map.call(lines, function (li) {
    var c = li.querySelector('.pos-ticket-cents');
    return c ? c.textContent : '';
  });
  if (prices.some(function (p) { return p.indexOf('$') < 0; })) return 'skip';
  var sub = Array.prototype.find.call(aside.querySelectorAll('.pos-ticket-row'), function (r) {
    return (r.textContent || '').indexOf('Subtotal') === 0;
  });
  if (!sub) return 'skip';
  var sum = prices.reduce(function (s, p) { return s + cents(p); }, 0);
  var shown = cents(sub.textContent || '');
  return sum === shown ? (lines.length > 0 ? 'ok' : 'skip') : 'lines add to ' + sum + ' cents but the subtotal shows ' + shown;
};
`;

/**
 * Taps whatever a hurried cashier might tap, anywhere on the screen, for `taps` taps
 * from a seed. After every tap: no page errors (the runner watches), and the app still
 * shows a screen; every few taps, once things settle, the ticket must add up.
 */
const monkey: Scenario = {
  name: 'monkey',
  async run(page, c) {
    await signIn(page, c);
    const next = random(c.seed);
    const trail: string[] = [];
    let compared = 0;
    const fail = (why: string): never => {
      throw new Error(`${why}
  seed ${String(c.seed)}, last taps: ${trail.slice(-15).join(' → ')}`);
    };
    for (let i = 0; i < c.taps; i++) {
      if (await page.getByRole('heading', { name: 'Sign in' }).isVisible()) await signIn(page, c);
      await page.evaluate(PAGE_HELPERS);
      // Each button's label and whether it builds the order (menu, builder, options, the
      // start tiles); labels are tidied here, not in the page.
      const found = await page.evaluate<{ label: string; builds: boolean }[]>(
        `window.__cashierButtons().map(function (b) {
          var label = b.getAttribute('aria-label') || b.textContent || '';
          var builds = !!b.closest('.pos-items, [aria-label="Pizza builder"]') ||
            label.indexOf('Start a pickup order') === 0;
          return { label: label, builds: builds };
        })`,
      );
      const labels = found.map((b) => b.label.replace(/\s+/g, ' ').trim());
      const allowed = labels.flatMap((label, index) =>
        // A delivery order with no address is never priced, so the money check could not run.
        label.startsWith('Sign out') || /^Delivery|delivery order|to delivery/i.test(label)
          ? []
          : [index],
      );
      if (allowed.length === 0) fail('no button to tap: the screen is stuck');
      // A cashier mostly taps the menu: three taps in four build the order, when it can.
      const building = allowed.filter((index) => found[index]?.builds === true);
      const pool = building.length > 0 && next() < 0.75 ? building : allowed;
      const index = pool[Math.floor(next() * pool.length)] ?? 0;
      trail.push((labels[index] ?? '?').slice(0, 30));
      await page.evaluate(
        `(function () { var b = window.__cashierButtons()[${String(index)}]; if (b) b.click(); })()`,
      );
      await page.waitForTimeout(80);
      if ((await page.locator('main').count()) === 0) fail('the app shows no screen');
      if (i % 10 === 9) {
        await page.waitForTimeout(400);
        await page.evaluate(PAGE_HELPERS);
        const verdict = await page.evaluate<string>('window.__cashierAddsUp()');
        if (verdict === 'ok') compared += 1;
        else if (verdict !== 'skip') fail(verdict);
      }
    }
    console.info(
      `    monkey: ${String(c.taps)} taps on ${String(new Set(trail).size)} different buttons; ` +
        `the ticket added up at ${String(compared)} settled checks`,
    );
    if (process.env['CASHIER_DEBUG'] !== undefined) {
      const counts = new Map<string, number>();
      for (const t of trail) counts.set(t, (counts.get(t) ?? 0) + 1);
      console.info([...counts].sort((a, b) => b[1] - a[1]).slice(0, 25));
    }
    if (compared === 0) fail('the ticket was never checked: the run never reached a priced ticket');
  },
};

export function scenarios(): Scenario[] {
  return [
    pair,
    pizzaFlow,
    halves,
    editInPlace,
    requiredChoice,
    forcedSandwich,
    kitchenWords,
    recordedPayment,
    dailyCloseCorrection,
    timeClock,
    monkey,
    dailyCloseFinal,
  ];
}
