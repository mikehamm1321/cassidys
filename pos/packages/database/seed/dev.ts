import { systemClock, systemIdGen } from '@cassidys/domain';
import { cassidysMenu } from '@cassidys/testing';
import { assertDevDatabase, createDb } from '../src/db';
import { MenuStore } from '../src/menu/store';
import { applyHardwareConfig } from '../src/production/hardware-config';
import { shopStations } from '../src/production/shop-stations';
import { hashPin, newPairingCode, tokenHash } from '../src/staff/crypto';
import { StaffStore } from '../src/staff/store';
import { addDevDrivers } from './dev-drivers';

/**
 * pnpm db:seed — development data: the location named by LOCATION_ID (as a
 * slug) and Cassidy's owner-supplied menu (packages/testing cassidysMenu)
 * published as version 1 (or the next version if the draft changed). Never run against the shop hub; the real menu
 * arrives through the owner's CSV import (M0-T04) and the admin editor.
 */
const DEV_PRINTER = 'Dev printer (not connected)';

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

    // The shop's three paper stations (owner 2026-11-14), all on one dev printer that is
    // switched off: orders send and their tickets wait in the print queue, and nothing tries
    // to reach a printer. Run again, it changes only what changed (matched by name).
    const stations = await applyHardwareConfig(db, {
      locationId: location.id,
      config: {
        printers: [
          {
            name: DEV_PRINTER,
            profile: 'escpos',
            transport: 'TCP',
            host: '127.0.0.1',
            port: 9100,
            enabled: false,
          },
        ],
        stations: shopStations({
          makeLine: DEV_PRINTER,
          appetizers: DEV_PRINTER,
          drivers: DEV_PRINTER,
        }),
      },
      ids: systemIdGen,
      now: systemClock.now(),
    });
    process.stdout.write(
      `kitchen stations: ${[...stations.stationsAdded, ...stations.stationsUpdated].join(', ')} on "${DEV_PRINTER}" (switched off)\n`,
    );

    const store = new MenuStore(db, systemClock, systemIdGen);
    const draft = await store.getDraft(location.id);
    const document = cassidysMenu(location.id);
    const latest = await store.getLatestPublished(location.id);
    if (draft !== undefined && latest?.document.status === 'verified') {
      process.stdout.write('a verified menu is published; not overwriting with the placeholder\n');
      return 0;
    }
    const saved = await store.saveDraft(location.id, document, {
      ...(draft === undefined ? {} : { expectedRevision: draft.revision }),
      updatedBy: null,
    });
    // Publish exactly the draft just saved, never one saved in the back office meanwhile.
    const published = await store.publish(location.id, {
      notes: "Cassidy's menu as supplied 2026-11-07 (pnpm db:seed)",
      expectedRevision: saved.revision,
    });
    process.stdout.write(
      `published Cassidy's menu v${published.version} (${published.id}) for ${slug}\n`,
    );

    // Dev staff (PINs are placeholders for the dev database only) and a pairing code.
    const staff = new StaffStore(db);
    const now = systemClock.now();
    const existing = await staff.listEmployees(location.id);
    const manager = ['Manager (dev)', 'MANAGER', '3456'] as const;
    if (existing.length === 0) {
      const ownerPin = process.env['SEED_OWNER_PIN'] ?? '1234';
      for (const [displayName, roleId, pin] of [
        ['Owner (dev)', 'OWNER', ownerPin],
        ['Cashier (dev)', 'CASHIER', '2345'],
        manager,
      ] as const) {
        await staff.createEmployee({
          id: systemIdGen.next(),
          locationId: location.id,
          displayName,
          roleId,
          pinHash: await hashPin(pin),
          now,
        });
      }
      process.stdout.write(
        `created dev staff: owner PIN ${ownerPin}, cashier PIN 2345, manager PIN 3456\n`,
      );
    } else if (!existing.some((e) => e.displayName === manager[0])) {
      // A dev database seeded before the manager was added gets it on the next seed, once.
      await staff.createEmployee({
        id: systemIdGen.next(),
        locationId: location.id,
        displayName: manager[0],
        roleId: manager[1],
        pinHash: await hashPin(manager[2]),
        now,
      });
      process.stdout.write('created dev manager: PIN 3456\n');
    }
    // Two dev drivers, so automatic delivery assignment can be tried (each added once).
    const drivers = await addDevDrivers(staff, location.id, now);
    if (drivers.length)
      process.stdout.write(`created ${drivers.join(', ')} (PINs in seed/dev-drivers.ts)
`);
    const code = newPairingCode();
    const expiresAt = new Date(now.getTime() + 10 * 60_000);
    await staff.createPairingCode({
      id: systemIdGen.next(),
      locationId: location.id,
      codeHash: tokenHash(code),
      createdByEmployeeId: null,
      now,
      expiresAt,
    });
    process.stdout.write(
      `device pairing code ${code} (valid 10 min): POST /v1/devices/register { pairingCode, name }\n`,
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
