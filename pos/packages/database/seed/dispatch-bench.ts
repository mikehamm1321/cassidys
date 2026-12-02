import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { placeholderMenuInput } from '@cassidys/testing';
import { createDb } from '../src/db';
import { MenuStore } from '../src/menu/store';
import { StaffStore } from '../src/staff/store';
import { hashPin } from '../src/staff/crypto';

export function assertDispatchBench(env: Record<string, string | undefined>, args: string[]) {
  if (env['NODE_ENV'] !== 'development' || args.length !== 1 || args[0] !== '--dev')
    throw new Error('Dispatch bench requires development and --dev');
  const url = new URL(env['DATABASE_URL'] ?? '');
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/cassidys_dev'
  )
    throw new Error('Dispatch bench permits only the loopback cassidys_dev database');
  if (
    !['localhost', '127.0.0.1', '::1'].includes(env['HOST'] ?? '127.0.0.1') ||
    (env['PORT'] ?? '4000') !== '4000'
  )
    throw new Error('Dispatch bench requires the local hub on port4000');
}
async function main() {
  assertDispatchBench(process.env, process.argv.slice(2));
  const db = createDb({
    connectionString: process.env['DATABASE_URL'] ?? '',
    max: 2,
    applicationName: 'cassidys-dispatch-bench',
  });
  const locationId = systemIdGen.next(),
    slug = `dev-dispatch-${locationId}`;
  try {
    // New location only: never republish or modify another location's menu or configuration.
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug,
        name: 'DEV Dispatch Bench — synthetic',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = placeholderMenuInput(locationId);
    menu.delivery = {
      zones: [
        {
          id: 'bench_zip',
          name: 'DEV test zone',
          feeCents: 300,
          minimumSubtotalCents: 0,
          shape: { kind: 'ZIP_CODES', zips: ['95076'], country: 'US' },
          active: true,
        },
      ],
      feeTaxable: false,
    };
    const range = [{ open: '00:00', close: '23:59' }];
    menu.hours = {
      MON: range,
      TUE: range,
      WED: range,
      THU: range,
      FRI: range,
      SAT: range,
      SUN: range,
    };
    const menus = new MenuStore(db, systemClock, systemIdGen);
    const saved = await menus.saveDraft(locationId, menu, { updatedBy: null });
    const published = await menus.publish(locationId, {
      notes: 'Synthetic dispatch browser bench; every price is placeholder',
      expectedRevision: saved.revision,
    });
    const staff = new StaffStore(db),
      employees = [];
    for (const [name, roleId, pin] of [
      ['DEV Bench Owner', 'OWNER', '1234'],
      ['DEV Driver One', 'DRIVER', '6789'],
      ['DEV Driver Two', 'DRIVER', '6790'],
    ] as const) {
      const id = systemIdGen.next();
      await staff.createEmployee({
        id,
        locationId,
        displayName: name,
        roleId,
        pinHash: await hashPin(pin),
        now: systemClock.now(),
      });
      employees.push({ id, name, roleId });
    }
    const stationId = systemIdGen.next();
    await db
      .insertInto('kitchen_stations')
      .values({
        id: stationId,
        location_id: locationId,
        name: 'DEV Dispatch KDS',
        mode: 'KDS',
        primary_printer_id: null,
        backup_printer_id: null,
        enabled: true,
      })
      .execute();
    await db
      .insertInto('routing_rules')
      .values({
        id: systemIdGen.next(),
        location_id: locationId,
        station_id: stationId,
        target_type: 'ALL',
        target_id: null,
        enabled: true,
      })
      .execute();
    const manifest = {
      locationId,
      slug,
      menuId: published.id,
      employees,
      stationId,
      createdAt: systemClock.now().toISOString(),
      synthetic: true,
    };
    const logs = new URL('../../../logs/', import.meta.url);
    await mkdir(logs, { recursive: true });
    await writeFile(new URL('dispatch-bench.json', logs), `${JSON.stringify(manifest, null, 2)}\n`);
    process.stdout.write(
      `Created synthetic location ${slug}; manifest logs/dispatch-bench.json. No printers configured.\n`,
    );
  } finally {
    await db.destroy();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'Dispatch bench setup failed'}\n`,
    );
    process.exitCode = 1;
  });
}
