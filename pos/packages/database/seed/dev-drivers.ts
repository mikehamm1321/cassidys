import { systemClock, systemIdGen } from '@cassidys/domain';
import { assertDevDatabase, createDb } from '../src/db';
import { hashPin } from '../src/staff/crypto';
import { StaffStore } from '../src/staff/store';

/**
 * Two dev drivers and a dev cook for a dev database that already has its menu and staff, so automatic
 * delivery assignment can be tried without running the whole seed again (which republishes
 * the menu). Adds each once; never touches anything else.
 *
 *   cd packages/database && pnpm exec tsx --env-file=../../.env seed/dev-drivers.ts
 *
 * The PINs are placeholders for the dev database only, the same ones `seed/dev.ts` uses.
 */
export const DEV_DRIVERS = [
  ['Driver A (dev)', '4567', 'DRIVER'],
  ['Driver B (dev)', '5678', 'DRIVER'],
  // A cook, so the kitchen screen can be tried signed in the way the shop will use it
  // (a cook on a paired kitchen screen stays signed in for the shift).
  ['Cook (dev)', '6789', 'COOK'],
] as const;

export async function addDevDrivers(
  staff: StaffStore,
  locationId: string,
  now: Date,
): Promise<string[]> {
  const added: string[] = [];
  const existing = await staff.listEmployees(locationId);
  for (const [displayName, pin, roleId] of DEV_DRIVERS) {
    if (existing.some((e) => e.displayName === displayName)) continue;
    await staff.createEmployee({
      id: systemIdGen.next(),
      locationId,
      displayName,
      roleId,
      pinHash: await hashPin(pin),
      now,
    });
    added.push(displayName);
  }
  return added;
}

async function main(): Promise<number> {
  const url = process.env['DATABASE_URL'];
  if (!url) {
    process.stderr.write('DATABASE_URL is not set\n');
    return 1;
  }
  assertDevDatabase(url, process.env['NODE_ENV']);
  const db = createDb({ connectionString: url, max: 2, applicationName: 'cassidys-seed' });
  try {
    const slug = process.env['LOCATION_ID'] ?? 'loc_main';
    const location = await db
      .selectFrom('locations')
      .select('id')
      .where('slug', '=', slug)
      .executeTakeFirst();
    if (!location) {
      process.stderr.write(`no location "${slug}": run pnpm db:seed first\n`);
      return 1;
    }
    const added = await addDevDrivers(new StaffStore(db), location.id, systemClock.now());
    process.stdout.write(
      added.length ? `created ${added.join(', ')}\n` : 'dev drivers already there\n',
    );
    return 0;
  } finally {
    await db.destroy();
  }
}

// Only when run directly: `seed/dev.ts` imports the function.
if (process.argv[1]?.replace(/\\/g, '/').endsWith('seed/dev-drivers.ts'))
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
