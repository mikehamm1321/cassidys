import { systemClock, systemIdGen } from '@cassidys/domain';
import { cassidysMenu } from '@cassidys/testing';
import { createDb } from '../src/db';
import { OVERWRITES, runMenuUpdate } from '../src/menu/menu-update';

/**
 * Merge wave 17's menu changes (the poster's toppings, the sandwich sequence and its salad
 * dressing) into a running hub's menu, keeping every back-office edit (delivery zones and
 * shapes, coupons, hours, prices, 86s, aliases, toppings and group members the owner added).
 * Dry run by default: prints what would change.
 *
 * It OVERWRITES: the order of the pizza toppings; the sort order of the sandwich groups;
 * which groups each of the six sandwiches asks, and in what order (a group taken off one is
 * put back); the Pizza Sandwich topping list (the poster's nineteen, owner-added ones kept
 * after). It removes beef, green onion, spinach and black beans everywhere.
 *
 * Wave 18 adds the sandwich meat add-ons (Pastrami, Salami, Ham, Turkey, Pepperoni, free,
 * printed ADD …) to the menu and the end of the sandwich extras; one already on the menu is
 * left exactly as it is. The dry run lists each one it would add.
 *
 * Wave 19 puts the pizza toppings in the owner's order (mushroom and bell pepper on the first
 * page) and adds what a meat sandwich comes with: the Comes with group (lettuce, tomato, mayo,
 * mustard, free defaults the kitchen does not print; a removal prints NO MAYO) and the meat
 * sandwiches asking it. A choice or group already on the menu by id is left as it is.
 *
 * Wave 20 adds the Sides category (Ranch 75, Chips 100, Jalapeños 75, BBQ Sauce 75, Anchovies
 * 75 cents; an item or category already there by id is left as it is) and sets a delivery
 * zone's fee to $7.00 only while it is still the $3.00 placeholder; any other fee is kept and
 * named in the notes (!). Shapes stay (minimum orders and the tax on the fee: wave 23).
 *
 * Wave 21 adds the four lunch specials from the shop's flyer (Personal pizza and soda $8.99,
 * Sandwich and soda $11.49, Personal pizza, salad and soda $13.99, Sandwich, salad and soda
 * $14.59; pastrami $1.00 more; Monday to Friday 11:00 until 16:00, counter and phone). A combo
 * already on the menu by id is left as it is; one whose items the menu lacks is skipped (!).
 *
 * Wave 23 (owner, 2026-11-23: "Opening hours are 11 am-10 pm Sunday-Thurs, then 11-11
 * Fri-Sat. Minimum delivery is $25. Fee is taxed."): sets the opening hours only while the
 * hub has none (its own are kept and named (!)); sets a delivery zone's minimum order to
 * $25.00 only while nobody chose it ($15.00, the old placeholder, or $0.00, what a first
 * shape used to start with; any other is kept and named (!)); and switches the delivery fee
 * to taxed. That last one is an OVERWRITE: if it was switched off in the back office on
 * purpose, running this switches it on again. Every delivery total changes with it.
 *
 *   pnpm --filter @cassidys/database exec tsx --env-file-if-exists=../../.env seed/menu-update.ts
 *   ... seed/menu-update.ts --apply             save the merged draft
 *   ... seed/menu-update.ts --apply --publish   and publish exactly that revision
 *   ... --publish-with-pending-edits            publish even though the draft also holds
 *                                               back-office edits not yet published
 *
 * Reads DATABASE_URL and LOCATION_ID (slug, default loc_main). Not for the shop hub without
 * the owner (H-PROD); refuses NODE_ENV=production.
 */
async function main(): Promise<number> {
  const url = process.env['DATABASE_URL'];
  const slug = process.env['LOCATION_ID'] ?? 'loc_main';
  const apply = process.argv.includes('--apply');
  const publishWithPendingEdits = process.argv.includes('--publish-with-pending-edits');
  const publish = process.argv.includes('--publish') || publishWithPendingEdits;
  if (url === undefined || url === '') {
    process.stderr.write('DATABASE_URL is not set.\n');
    return 78;
  }
  if (process.env['NODE_ENV'] === 'production') {
    process.stderr.write('Refusing to run with NODE_ENV=production (the shop hub is H-PROD).\n');
    return 2;
  }
  if (publish && !apply) {
    process.stderr.write('--publish needs --apply.\n');
    return 2;
  }
  const db = createDb({ connectionString: url, max: 2, applicationName: 'cassidys-menu-update' });
  try {
    const location = await db
      .selectFrom('locations')
      .select('id')
      .where('slug', '=', slug)
      .executeTakeFirst();
    if (location === undefined) {
      process.stderr.write(`No location ${slug}.\n`);
      return 1;
    }
    const result = await runMenuUpdate(
      { db, clock: systemClock, idGen: systemIdGen },
      location.id,
      cassidysMenu(location.id),
      { apply, publish, publishWithPendingEdits },
    );
    const out: string[] = [
      `Menu update for ${slug}, starting from the ${result.base === 'draft' ? 'draft' : 'latest published menu'}.`,
      'This update overwrites:',
      ...OVERWRITES.map((o) => `  * ${o}`),
      'Changes:',
    ];
    if (result.changes.length === 0) out.push('- nothing to change: the menu is up to date.');
    else out.push(...result.changes.map((c) => `- ${c}`));
    out.push(...result.notes.map((n) => `! ${n}`));
    if (result.unpublishedEdits)
      out.push(
        '! The draft holds back-office edits not yet published; --publish refuses unless --publish-with-pending-edits.',
      );
    if (!apply && result.changes.length > 0)
      out.push('Dry run: nothing saved. Run again with --apply (and --publish) to save it.');
    if (result.draftRevision !== undefined && result.applied)
      out.push(`Saved as draft revision ${String(result.draftRevision)}.`);
    if (result.publishedVersion !== undefined)
      out.push(`Published as menu version ${String(result.publishedVersion)}.`);
    process.stdout.write(`${out.join('\n')}\n`);
    if (result.refused !== undefined) {
      process.stderr.write(`${result.refused}\n`);
      return 1;
    }
    return 0;
  } finally {
    await db.destroy();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
