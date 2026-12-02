/**
 * The load test's shop, on its own throwaway database (`cassidys_e2e_load` plus the worktree's
 * TEST_DATABASE_SUFFIX), written on the rush's clock: Cassidy's menu with one synthetic
 * 5-mile delivery circle, staff with placeholder PINs, paired devices, one paper make line on
 * the fake printer, one kitchen screen, three driver phones and an AI phone-agent key.
 * Synthetic data only.
 */
import { randomUUID } from 'node:crypto';
import {
  createDb,
  hashPin,
  IntegrationKeyStore,
  MenuStore,
  newToken,
  resetAndMigrate,
  StaffStore,
  tokenHash,
  type Db,
} from '@cassidys/database';
import { cassidysMenuInput, ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { SHOP, ZONE_ID, ZONE_MILES } from './geo';
import type { SimClock } from './sim-clock';

export const DB_SUITE = 'cassidys_e2e_load';
export const LOCATION_SLUG = 'loc_load';

/** Placeholder PINs for this throwaway database only. */
export const PEOPLE = {
  owner: { name: 'Owner (load)', role: 'OWNER', pin: '1234' },
  manager: { name: 'Manager (load)', role: 'MANAGER', pin: '3456' },
  cashier1: { name: 'Cashier A (load)', role: 'CASHIER', pin: '2345' },
  cashier2: { name: 'Cashier B (load)', role: 'CASHIER', pin: '2346' },
  cashier3: { name: 'Cashier C (load)', role: 'CASHIER', pin: '2347' },
  cook: { name: 'Cook (load)', role: 'COOK', pin: '6789' },
  driver1: { name: 'Driver A (load)', role: 'DRIVER', pin: '4567' },
  driver2: { name: 'Driver B (load)', role: 'DRIVER', pin: '5678' },
  driver3: { name: 'Driver C (load)', role: 'DRIVER', pin: '5679' },
} as const;
export type Person = keyof typeof PEOPLE;

export const DEVICES = {
  T1: 'TERMINAL',
  T2: 'TERMINAL',
  T3: 'TERMINAL',
  OFFICE: 'TERMINAL',
  WATCH: 'TERMINAL',
  KDS: 'KDS',
  PHONE1: 'DISPATCH',
  PHONE2: 'DISPATCH',
  PHONE3: 'DISPATCH',
} as const;
export type DeviceName = keyof typeof DEVICES;

export interface SeededShop {
  url: string;
  locationId: string;
  employees: Record<Person, string>;
  devices: Record<DeviceName, string>;
  printerId: string;
  paperStationId: string;
  kdsStationId: string;
  aiKey: string;
}

/** Only a local Postgres, and never the dev database. */
export function databaseBaseUrl(): string {
  const base = testDatabaseBaseUrl();
  if (base === undefined) throw new Error('Set TEST_DATABASE_URL (see docs/runbooks/dev-setup.md)');
  const host = new URL(base).hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host))
    throw new Error(`The load test runs only against a local database, not ${host}`);
  return base;
}

export async function seedShop(clock: SimClock): Promise<SeededShop> {
  const url = await ensureTestDatabase(databaseBaseUrl(), DB_SUITE);
  const name = new URL(url).pathname.slice(1);
  if (name === 'cassidys' || name === 'cassidys_dev' || !name.startsWith(DB_SUITE))
    throw new Error(`Refusing to use database ${name}`);
  const db = createDb({ connectionString: url, max: 2, applicationName: 'cassidys-load-seed' });
  try {
    await resetAndMigrate(db);
    return { url, ...(await seed(db, clock)) };
  } finally {
    await db.destroy();
  }
}

async function seed(db: Db, clock: SimClock): Promise<Omit<SeededShop, 'url'>> {
  const now = clock.now();
  const ids = { next: () => randomUUID() };
  const locationId = randomUUID();
  await db
    .insertInto('locations')
    .values({
      id: locationId,
      slug: LOCATION_SLUG,
      name: "Cassidy's Pizza (load test)",
      timezone: 'America/Los_Angeles',
      business_day_cutoff: '04:00',
      currency: 'USD',
      settings: JSON.stringify({}),
    })
    .execute();

  // Cassidy's menu as supplied, plus one synthetic delivery circle (the real area is Q-06).
  const menu = cassidysMenuInput(locationId);
  menu.delivery = {
    zones: [
      {
        id: ZONE_ID,
        name: 'Load test circle',
        feeCents: 300,
        minimumSubtotalCents: 0,
        shape: { kind: 'RADIUS_MILES', miles: ZONE_MILES, center: SHOP },
        active: true,
      },
    ],
    feeTaxable: false,
  };
  const menus = new MenuStore(db, clock, ids as never);
  const saved = await menus.saveDraft(locationId, menu, { updatedBy: null });
  await menus.publish(locationId, {
    notes: 'Load test menu (synthetic delivery circle)',
    expectedRevision: saved.revision,
  });

  const staff = new StaffStore(db);
  const employees = {} as Record<Person, string>;
  for (const [key, p] of Object.entries(PEOPLE) as [Person, (typeof PEOPLE)[Person]][]) {
    const id = randomUUID();
    await staff.createEmployee({
      id,
      locationId,
      displayName: p.name,
      roleId: p.role,
      pinHash: await hashPin(p.pin),
      now,
    });
    employees[key] = id;
  }
  const devices = {} as Record<DeviceName, string>;
  for (const [key, kind] of Object.entries(DEVICES) as [
    DeviceName,
    (typeof DEVICES)[DeviceName],
  ][]) {
    const token = newToken();
    await staff.registerDevice({
      id: randomUUID(),
      locationId,
      kind,
      name: `Load ${key}`,
      tokenHash: tokenHash(token),
      now,
    });
    devices[key] = token;
  }

  // One paper make line on the fake printer and one kitchen screen; every item goes to both.
  const printerId = randomUUID(),
    paperStationId = randomUUID(),
    kdsStationId = randomUUID();
  await db
    .insertInto('printers')
    .values({
      id: printerId,
      location_id: locationId,
      name: 'Load make-line printer',
      profile: 'escpos',
      transport: 'TCP',
      host: '127.0.0.1',
      port: 9,
      enabled: true,
    })
    .execute();
  await db
    .insertInto('kitchen_stations')
    .values([
      {
        id: paperStationId,
        location_id: locationId,
        name: 'Make line (paper)',
        mode: 'PAPER',
        enabled: true,
        primary_printer_id: printerId,
        backup_printer_id: null,
      },
      {
        id: kdsStationId,
        location_id: locationId,
        name: 'Kitchen screen',
        mode: 'KDS',
        enabled: true,
        primary_printer_id: null,
        backup_printer_id: null,
      },
    ])
    .execute();
  await db
    .insertInto('routing_rules')
    .values(
      [paperStationId, kdsStationId].map((station_id) => ({
        id: randomUUID(),
        location_id: locationId,
        station_id,
        target_type: 'ALL' as const,
        target_id: null,
      })),
    )
    .execute();

  const aiKey = (
    await new IntegrationKeyStore(db).create({
      id: randomUUID(),
      locationId,
      name: 'Load test phone agent',
      scope: 'ai-orders',
      now,
    })
  ).key;
  return { locationId, employees, devices, printerId, paperStationId, kdsStationId, aiKey };
}
