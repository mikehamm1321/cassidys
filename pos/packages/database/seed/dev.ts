import { systemClock, systemIdGen } from '@cassidys/domain';
import { placeholderMenu } from '@cassidys/testing';
import { assertDevDatabase, createDb } from '../src/db';
import { MenuStore } from '../src/menu/store';

/**
 * pnpm db:seed — development data: the location named by LOCATION_ID (as a
 * slug) and the PLACEHOLDER menu published as version 1 (or the next version
 * if the draft changed). Never run against the shop hub; the real menu
 * arrives through the owner's CSV import (M0-T04) and the admin editor.
 */
async function main(): Promise<number> {
  const url = process.env['DATABASE_URL'];
  const slug = process.env['LOCATION_ID'] ?? 'loc_main';
  if (url === undefined || url === '') {
    process.stderr.write('DATABASE_URL is not set.\n');
    return 78;
  }
  assertDevDatabase(url, process.env['NODE_ENV']);
  const db = createDb({ connectionString: url, max: 2, applicationName: 'cassidys-seed' });
  try {
    let location = await db
      .selectFrom('locations')
      .select(['id', 'slug'])
      .where('slug', '=', slug)
      .executeTakeFirst();
    if (location === undefined) {
      const id = systemIdGen.next();
      await db
        .insertInto('locations')
        .values({
          id,
          slug,
          name: "Cassidy's Pizza (dev)",
          timezone: 'America/Los_Angeles',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: JSON.stringify({}),
        })
        .execute();
      location = { id, slug };
      process.stdout.write(`created location ${slug} (${id})\n`);
    }

    const store = new MenuStore(db, systemClock, systemIdGen);
    const draft = await store.getDraft(location.id);
    const document = placeholderMenu(location.id);
    const latest = await store.getLatestPublished(location.id);
    if (draft !== undefined && latest?.document.status === 'verified') {
      process.stdout.write('a verified menu is published; not overwriting with the placeholder\n');
      return 0;
    }
    await store.saveDraft(location.id, document, {
      ...(draft === undefined ? {} : { expectedRevision: draft.revision }),
      updatedBy: null,
    });
    const published = await store.publish(location.id, {
      notes: 'placeholder menu (pnpm db:seed)',
    });
    process.stdout.write(
      `published placeholder menu v${published.version} (${published.id}) for ${slug}\n`,
    );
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
