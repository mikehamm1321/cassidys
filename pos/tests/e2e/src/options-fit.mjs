// Item options fit (N-10, 2026-11-24): does every option of an item fit the shop's screen?
//
//   pnpm --filter @cassidys/test-e2e options-fit -- --pos http://localhost:5181 \
//     --pair-from C:/Dev/cassidys-pos --label after
//
// It walks every step of the item kinds that use the item options panel (the six sandwiches,
// wings, garlic twists (the one item with sizes on the practice menu), a salad, two sodas) at
// 1024 by 768 (the shop's 15-inch counter screens, full screen, 100% scaling), 1280 by 800
// and 1920 by 1080, and measures the
// panel: how much it scrolls, whether every tile is wholly in view, tile sizes, name sizes,
// names cut off, a picture over its name. It takes pictures of the Salami Sandwich's steps
// and of each kind's last step at 1024 by 768.
//
// The guard (the fault a person found by hand on 2026-11-23, R-107): at 1024 by 768, on each
// sandwich's last step, the element at the centre of every option tile is that tile (after
// the tile is scrolled into view): no tile is drawn under another band or the bar. And with no
// banner over the screen, every extra and every "Comes with" tile is in view without
// scrolling, with the Cancel / Next bar. Exit code 1 when either fails.
//
// "No banner" is measured by hiding the printer alert for the measurement only (the practice
// hub has no printer, so its alert is always up); "with banner" is the screen as it is.
//
// Practice hubs only: the POS must be on this PC. It signs in with the dev owner PIN, builds
// one practice order, cancels every item and discards the order: nothing is sent or printed.
//
// Options (after `--`):
//   --pos <url>         the POS screen (default http://localhost:5181, a dev server)
//   --pair-from <dir>   where `pnpm hub:pair` runs (default: this workspace)
//   --out <dir>         pictures and report (default docs/audits/ui-night-2026-11-24)
//   --label <name>      "before", "after" (default "run")
//   --sizes <list>      screen sizes (default 1024x768,1280x800,1920x1080)
//   --browser <path>    a Chromium or Edge program (default: the installed Microsoft Edge)
/* global console, document, getComputedStyle, window */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : args[at + 1];
};
const POS = option('pos', 'http://localhost:5181').replace(/\/$/, '');
const PAIR_FROM = resolve(option('pair-from', ROOT));
const OUT = resolve(ROOT, option('out', join('docs', 'audits', 'ui-night-2026-11-24')));
const LABEL = option('label', 'run');
const BROWSER = option('browser', process.env.CAPTURE_BROWSER);
const OWNER_PIN = '1234';
const SIZES = option('sizes', '1024x768,1280x800,1920x1080')
  .split(',')
  .map((s) => {
    const [width, height] = s.split('x').map(Number);
    return { width, height };
  });
/** Menu group, item; the first answer is taken at each step. */
const ITEMS = [
  ['Sandwiches', 'Pastrami Sandwich'],
  ['Sandwiches', 'Salami Sandwich'],
  ['Sandwiches', 'Ham Sandwich'],
  ['Sandwiches', 'Turkey Sandwich'],
  ['Sandwiches', 'Combo Sandwich'],
  ['Sandwiches', 'Pizza Sandwich'],
  ['Appetizers', /Wings/],
  ['Appetizers', /Garlic Twists/],
  ['Salads', /Salad/],
  ['Beverages', /16 oz Bottled/],
  ['Beverages', /2 Liter/],
];

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(POS).hostname)) {
  console.error(`options-fit: ${POS} is not on this PC. Practice hubs only.`);
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });

function pairingCode() {
  const out = spawnSync('pnpm hub:pair', { cwd: PAIR_FROM, shell: true, encoding: 'utf8' });
  const code = /pairing code (\d{6})/i.exec(`${out.stdout}`)?.[1];
  if (out.status !== 0 || code === undefined)
    throw new Error(`no pairing code from ${PAIR_FROM}\n${out.stdout}${out.stderr}`);
  return code;
}

const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** Everything measured on the panel as it is on screen now. */
function measure() {
  const panel = document.querySelector('section.pos-sp1-options');
  if (panel === null) return null;
  const view = panel.getBoundingClientRect();
  const corner = panel.querySelector('.pos-item-corner');
  const bar = corner?.getBoundingClientRect();
  // What a cashier can see of the options: the panel, above the pinned bar.
  const seeTop = Math.max(view.top, 0);
  const seeBottom = Math.min(bar ? bar.top : view.bottom, window.innerHeight);
  const tiles = [...panel.querySelectorAll('.ui-paged-grid > button')];
  const rect = (r) => [Math.round(r.top), Math.round(r.height), Math.round(r.width)];
  const tileFacts = tiles.map((t) => {
    const r = t.getBoundingClientRect();
    const label = t.querySelector('.ui-tile-label');
    const photo = t.querySelector('.ui-tile-icon');
    const lr = label?.getBoundingClientRect();
    const pr = photo?.getBoundingClientRect();
    const overlap =
      lr !== undefined &&
      pr !== undefined &&
      pr.height > 0 &&
      Math.min(lr.bottom, pr.bottom) - Math.max(lr.top, pr.top) > 1 &&
      Math.min(lr.right, pr.right) - Math.max(lr.left, pr.left) > 1;
    const cut =
      label !== null &&
      (label.scrollWidth > label.clientWidth + 1 || label.scrollHeight > label.clientHeight + 1);
    return {
      name: (label?.textContent ?? t.textContent ?? '').trim(),
      height: Math.round(r.height),
      width: Math.round(r.width),
      inView: r.top >= seeTop - 0.5 && r.bottom <= seeBottom + 0.5,
      font: label ? Number(getComputedStyle(label).fontSize.replace('px', '')) : 0,
      cut,
      overlap,
      arrow: t.classList.contains('ui-paged-arrow'),
    };
  });
  const comesTitle = panel.querySelector('.pos-comes-with .pb-band-title');
  const ct = comesTitle?.getBoundingClientRect();
  const q = (sel) => {
    const e = panel.querySelector(sel);
    return e ? rect(e.getBoundingClientRect()) : null;
  };
  return {
    panel: rect(view),
    scroll: panel.scrollHeight - panel.clientHeight,
    head: q('.pb-head'),
    chips: q('.pos-step-chips'),
    chip: q('.pos-step-chips .pos-chip'),
    extras: q('.pb-band-grow'),
    comesWith: q('.pos-comes-with'),
    corner: bar ? rect(bar) : null,
    cornerInView: bar !== undefined && bar.bottom <= window.innerHeight + 0.5 && bar.top >= 0,
    comesTitleInView:
      ct === undefined ? null : ct.top >= seeTop - 0.5 && ct.bottom <= seeBottom + 0.5,
    tiles: tileFacts,
    title: panel.querySelector('.pb-band-title')?.textContent ?? '',
  };
}

/** The guard: each tile, scrolled into view, is the element at its own centre. */
function centreHits() {
  const panel = document.querySelector('section.pos-sp1-options');
  const missed = [];
  for (const t of panel.querySelectorAll('.ui-paged-grid > button')) {
    t.scrollIntoView({ block: 'nearest' });
    const r = t.getBoundingClientRect();
    const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (at === null || !(at === t || t.contains(at)))
      missed.push(`${t.textContent.trim()} (under ${at ? at.className || at.tagName : 'nothing'})`);
  }
  panel.scrollTop = 0;
  return missed;
}

const report = [];
const failures = [];

const browser = await chromium.launch(
  BROWSER === undefined ? { channel: 'msedge' } : { executablePath: BROWSER },
);
try {
  const context = await browser.newContext({ viewport: SIZES[0], deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(`${POS}/#pair=${pairingCode()}`);
  const button = (name) => page.getByRole('button', { name }).first();
  const signIn = async () => {
    await page.getByRole('heading', { name: 'Sign in' }).waitFor();
    await button(/^Owner/).click();
    for (const d of OWNER_PIN) await page.getByRole('button', { name: d, exact: true }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'Sign in' }).waitFor({ state: 'detached' });
  };
  const backIn = async () => {
    if (
      await page
        .getByRole('heading', { name: 'Sign in' })
        .isVisible()
        .catch(() => false)
    )
      await signIn();
  };
  await signIn();
  await page.waitForTimeout(800);
  for (let i = 0; i < 4; i++) {
    const close = page.getByRole('button', { name: /^(Dismiss|Close notification|✕|×)$/ }).first();
    if ((await close.count()) === 0) break;
    await close.click().catch(() => undefined);
  }
  await button(/^Take an order/).click();
  await page.waitForTimeout(600);

  for (const size of SIZES) {
    await page.setViewportSize(size);
    const sizeName = `${String(size.width)}x${String(size.height)}`;
    for (const [group, item] of ITEMS) {
      await backIn();
      await button(new RegExp(`^${group}`)).click();
      await page.waitForTimeout(300);
      const tile = page.locator('.pos-items-band button', { hasText: item }).first();
      if ((await tile.count()) === 0) {
        report.push({ size: sizeName, item: String(item), missing: true });
        continue;
      }
      const itemName = (await tile.locator('.ui-tile-label').innerText()).trim();
      await tile.click();
      await page.waitForTimeout(400);
      for (let n = 1; n <= 8; n++) {
        await page.waitForTimeout(250);
        const panel = page.locator('section.pos-sp1-options');
        if ((await panel.count()) === 0) break;
        const facts = await page.evaluate(measure);
        const last =
          (await page.locator('.pos-step-chips .pos-chip').count()) <= 1
            ? true
            : await page
                .locator('.pos-step-chips li:last-child .pos-chip')
                .getAttribute('aria-pressed')
                .then((v) => v === 'true');
        const entry = { size: sizeName, item: itemName, step: n, last, banner: true, ...facts };
        report.push(entry);
        const pictureThis = size.width === 1024 && (itemName === 'Salami Sandwich' || last);
        if (pictureThis)
          await page.screenshot({
            path: join(OUT, `${LABEL}-${slug(itemName)}-step${String(n)}.png`),
          });
        if (last) {
          // The same step with no banner over the screen.
          await page.evaluate(() => {
            for (const e of document.querySelectorAll('.pos-printer-alert'))
              e.style.display = 'none';
          });
          await page.waitForTimeout(250);
          const bare = await page.evaluate(measure);
          report.push({ size: sizeName, item: itemName, step: n, last, banner: false, ...bare });
          if (size.width === 1024 && itemName === 'Salami Sandwich')
            await page.screenshot({
              path: join(OUT, `${LABEL}-${slug(itemName)}-step${String(n)}-no-banner.png`),
            });
          const sandwich = /Sandwich/.test(itemName);
          if (size.width === 1024 && sandwich) {
            const missed = await page.evaluate(centreHits);
            if (missed.length > 0)
              failures.push(
                `${itemName} at ${sizeName}: tile under something: ${missed.join('; ')}`,
              );
            const out = bare.tiles.filter((t) => !t.inView).map((t) => t.name);
            if (bare.comesWith !== null && out.length > 0)
              failures.push(
                `${itemName} at ${sizeName}, no banner: not in view: ${out.join(', ')}`,
              );
            if (!bare.cornerInView)
              failures.push(`${itemName} at ${sizeName}: the bar is not in view`);
          }
          await page.evaluate(() => {
            for (const e of document.querySelectorAll('.pos-printer-alert')) e.style.display = '';
          });
          break;
        }
        // Answer this step (the first tile that can be chosen), else Next.
        const open = page
          .locator(
            'section.pos-sp1-options .pb-band-grow .ui-paged-grid > button:not(:disabled):not(.ui-tile-selected):not(.ui-paged-arrow)',
          )
          .first();
        const forced = (await page.locator('section.pos-sp1-options .pos-forced').count()) > 0;
        if (forced && (await open.count()) > 0) await open.click();
        else
          await page
            .locator('section.pos-sp1-options .pos-item-corner')
            .getByRole('button', { name: /^Next/ })
            .click();
      }
      // Cancel the item: nothing goes on the ticket.
      if ((await page.locator('section.pos-sp1-options').count()) > 0)
        await page
          .locator('section.pos-sp1-options')
          .getByRole('button', { name: /^Cancel item/ })
          .click();
      await page.waitForTimeout(250);
    }
  }
  await page.setViewportSize(SIZES[0]);
  await backIn();
  const discard = page.getByRole('button', { name: /^Discard order/ }).first();
  if (await discard.isEnabled().catch(() => false)) {
    await discard.click();
    await page
      .getByRole('button', { name: 'Discard', exact: true })
      .click()
      .catch(() => undefined);
  }
  await context.close();
} finally {
  await browser.close();
}

const line = (r) => {
  if (r.missing) return `| ${r.size} | ${r.item} | not on the menu | | | | | | |`;
  const t = r.tiles ?? [];
  const minH = t.length ? Math.min(...t.map((x) => x.height)) : '';
  const minW = t.length ? Math.min(...t.map((x) => x.width)) : '';
  const minF = t.length ? Math.min(...t.filter((x) => !x.arrow).map((x) => x.font)) : '';
  const out = t.filter((x) => !x.inView).length;
  const cut = t.filter((x) => x.cut).map((x) => x.name);
  const over = t.filter((x) => x.overlap).map((x) => x.name);
  return `| ${r.size} | ${r.item} ${String(r.step)}${r.last ? ' (last)' : ''}${r.banner ? '' : ', no banner'} | ${String(r.panel?.[1])} | ${String(r.scroll)} | ${String(t.length)} / ${String(out)} | ${String(minH)} x ${String(minW)} | ${String(minF)} | ${r.comesTitleInView === null ? '' : r.comesTitleInView ? 'yes' : 'NO'} | ${[...cut.map((n) => `cut: ${n}`), ...over.map((n) => `overlap: ${n}`)].join('; ')} |`;
};
writeFileSync(join(OUT, `${LABEL}-options-fit.json`), JSON.stringify(report, null, 2));
writeFileSync(
  join(OUT, `${LABEL}-options-fit.md`),
  [
    `# Item options fit: ${LABEL}`,
    '',
    'Panel = the options panel height (px); scroll = how far it scrolls; tiles / out of view;',
    'smallest tile (h x w); smallest name (px); "Comes with" heading in view.',
    '',
    '| Size | Item, step | Panel | Scroll | Tiles / out | Smallest tile | Name px | Comes with | Faults |',
    '|---|---|---|---|---|---|---|---|---|',
    ...report.map(line),
    '',
    '## Guard',
    '',
    ...(failures.length === 0
      ? ['- ok: every tile is its own centre; with no banner all in view']
      : failures.map((f) => `- **FAILED**: ${f}`)),
    '',
  ].join('\n'),
);
console.log(`options-fit: ${String(report.length)} states measured, pictures in ${OUT}`);
for (const f of failures) console.log(`  FAILED ${f}`);
process.exit(failures.length === 0 ? 0 : 1);
