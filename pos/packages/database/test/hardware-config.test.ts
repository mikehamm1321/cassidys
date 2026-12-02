import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import {
  applyHardwareConfig,
  HardwareConfigError,
  parseHardwareConfig,
} from '../src/production/hardware-config';
import { ensureLocation } from '../src/staff/setup';
import { readFileSync } from 'node:fs';
import { DRIVERS_STATION_KEY, shopStations, stationKey } from '../src/production/shop-stations';

/** M10-T03b: printers and kitchen stations from the install file (no settings screen yet). */
const FILE = {
  printers: [
    { name: 'Kitchen', profile: 'escpos', transport: 'TCP', host: '192.168.1.50', port: 9100 },
    { name: 'Counter', profile: 'star-line', transport: 'WINDOWS', queueName: 'Star TSP100' },
  ],
  stations: [
    {
      name: 'Pizza line',
      mode: 'BOTH',
      printer: 'Kitchen',
      backup: 'Counter',
      routes: [{ type: 'ALL' }],
    },
    { name: 'Salads', mode: 'KDS', routes: [{ type: 'CATEGORY', id: 'salads' }] },
  ],
};

describe('parsing the printer file', () => {
  it('accepts a good file', () => {
    const config = parseHardwareConfig(FILE);
    expect(config.printers).toHaveLength(2);
    expect(config.stations).toHaveLength(2);
  });

  it('lists every problem at once, by name', () => {
    let message = '';
    try {
      parseHardwareConfig({
        printers: [
          { name: 'Kitchen', profile: 'laser', transport: 'TCP' },
          { name: 'Kitchen', profile: 'escpos', transport: 'WINDOWS', host: '10.0.0.1' },
          {
            name: 'Bad host',
            profile: 'escpos',
            transport: 'TCP',
            host: 'http://x/;rm',
            port: 70000,
          },
        ],
        stations: [
          { name: 'Line', mode: 'PAPER', routes: [] },
          {
            name: 'Odd',
            mode: 'BOTH',
            printer: 'Kitchen',
            backup: 'Kitchen',
            routes: [{ type: 'ITEM' }],
          },
        ],
      });
    } catch (error) {
      expect(error).toBeInstanceOf(HardwareConfigError);
      message = (error as Error).message;
    }
    for (const part of [
      'Kitchen: profile is one of',
      'Kitchen: a network printer needs its host',
      'Kitchen: named twice',
      'Kitchen: a Windows printer needs its queueName',
      'Kitchen: a Windows printer has no host',
      'Bad host: a network printer needs its host',
      'Bad host: port is 1 to 65535',
      'Line: a PAPER station needs its printer',
      'Line: routes lists what goes there',
      'Odd: the backup must be another printer',
      'Odd route 1: ITEM needs the menu id',
    ])
      expect(message).toContain(part);
  });

  it('refuses addresses that are not a shop printer, share names, repeats and empty entries', () => {
    let message = '';
    try {
      parseHardwareConfig({
        printers: [
          { name: 'Loop', profile: 'escpos', transport: 'TCP', host: '127.0.0.1' },
          { name: 'Local', profile: 'escpos', transport: 'TCP', host: 'localhost' },
          { name: 'Link', profile: 'escpos', transport: 'TCP', host: '169.254.1.2' },
          { name: 'Share', profile: 'escpos', transport: 'WINDOWS', queueName: '\\\\server\\q' },
          null,
        ],
        stations: [
          { name: 'Twice', mode: 'KDS', routes: [{ type: 'ALL' }, { type: 'ALL' }] },
          {
            name: 'Spaces',
            mode: 'KDS',
            routes: [
              { type: 'ITEM', id: 'a' },
              { type: 'ITEM', id: ' a' },
            ],
          },
        ],
      });
    } catch (error) {
      message = (error as Error).message;
    }
    for (const part of [
      'Loop: 127.0.0.1 is not a printer on the shop network',
      'Local: localhost is not a printer on the shop network',
      'Link: 169.254.1.2 is not a printer on the shop network',
      'Share: use the printer',
      'printer 5: not an entry',
      'Twice route 2: listed twice',
      'Spaces route 2: listed twice',
    ])
      expect(message).toContain(part);
  });

  it('refuses something that is not a printer file', () => {
    expect(() => parseHardwareConfig('printers')).toThrow(HardwareConfigError);
    expect(() => parseHardwareConfig(null)).toThrow(HardwareConfigError);
  });

  it('lets the drivers station have no routes, on paper only, and refuses look-alike names', () => {
    const printers = [{ name: 'P', profile: 'star-line', transport: 'TCP', host: '10.0.0.5' }];
    expect(
      parseHardwareConfig({
        printers,
        stations: [{ name: 'Drivers', mode: 'PAPER', printer: 'P', routes: [] }],
      }).stations,
    ).toHaveLength(1);
    let message = '';
    try {
      parseHardwareConfig({
        printers,
        stations: [
          { name: 'drivers', mode: 'KDS', routes: [] },
          { name: 'Make line', mode: 'PAPER', printer: 'P', routes: [{ type: 'ALL' }] },
          { name: 'make_line', mode: 'PAPER', printer: 'P', routes: [{ type: 'ALL' }] },
          { name: 'Appetizers', mode: 'PAPER', printer: 'P', routes: [] },
        ],
      });
    } catch (error) {
      message = (error as Error).message;
    }
    for (const part of [
      "drivers: the drivers station prints the driver's receipt: mode PAPER",
      'make_line: the same name as station Make line',
      'Appetizers: routes lists what goes there',
    ])
      expect(message).toContain(part);
  });

  it('reads a printer’s own drawer pulse, cut, feed and status check, and refuses what the code could not honour', () => {
    const base = { name: 'Counter', profile: 'escpos', transport: 'TCP', host: '192.168.1.50' };
    const ok = parseHardwareConfig({
      printers: [
        {
          ...base,
          drawer: { pin: 5, onMs: 120, offMs: 240 },
          cut: 'full',
          feedLines: 3,
          statusCheck: true,
        },
      ],
      stations: [],
    });
    expect(ok.printers[0]).toMatchObject({
      drawer: { pin: 5, onMs: 120, offMs: 240 },
      cut: 'full',
      feedLines: 3,
      statusCheck: true,
    });
    const refused = (printer: object): string => {
      try {
        parseHardwareConfig({ printers: [printer], stations: [] });
        return '';
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(refused({ ...base, drawer: { pin: 3, onMs: 50, offMs: 500 } })).toContain(
      'Counter: drawer is',
    );
    expect(refused({ ...base, cut: 'tear' })).toContain('Counter: cut is partial, full or none');
    expect(refused({ ...base, feedLines: 40 })).toContain('Counter: feedLines is 0 to 12');
    // A Star printer's pulse is set in the printer; a status check needs ESC/POS on the network.
    expect(
      refused({ ...base, profile: 'star-line', drawer: { pin: 2, onMs: 50, offMs: 500 } }),
    ).toContain('Counter: drawer is for an escpos printer');
    expect(
      refused({
        name: 'Counter',
        profile: 'escpos',
        transport: 'WINDOWS',
        queueName: 'POSBANK A11',
        statusCheck: true,
      }),
    ).toContain('Counter: statusCheck is for an escpos printer on the network (TCP)');
    expect(refused({ ...base, profile: 'star-line', statusCheck: true })).toContain(
      'statusCheck is for',
    );
    // Switched off is the same as not set, on any printer.
    expect(refused({ ...base, profile: 'star-line', statusCheck: false })).toBe('');
  });

  it('checks the one-printer file for a first test at home: the A11 on USB, 42 characters a line, the shop’s three stations on it', () => {
    const raw = JSON.parse(
      readFileSync(new URL('../seed/home-one-printer.example.json', import.meta.url), 'utf8'),
    ) as unknown;
    const config = parseHardwareConfig(raw);
    // POSBANK's product page: 180 dpi, Font A 42 characters a line (not the default 48).
    expect(config.printers).toEqual([
      {
        name: 'A11 (home test)',
        profile: 'escpos',
        transport: 'WINDOWS',
        queueName: 'POSBANK A11',
        columns: 42,
        widthDots: 504,
      },
    ]);
    // The shop's stations and routes, every one on the single printer and none with a backup.
    expect(config.stations).toEqual(
      shopStations({
        makeLine: 'A11 (home test)',
        appetizers: 'A11 (home test)',
        drivers: 'A11 (home test)',
      }).map(({ backup: _backup, ...station }) => station),
    );
  });

  it("checks the shop's example file: 5 Star printers, 3 paper stations, the default routes", () => {
    const raw = JSON.parse(
      readFileSync(new URL('../seed/shop-hardware.example.json', import.meta.url), 'utf8'),
    ) as unknown;
    const config = parseHardwareConfig(raw);
    expect(config.printers.map((p) => [p.name, p.profile, p.transport])).toEqual([
      ['Make line printer', 'star-line', 'TCP'],
      ['Appetizers printer', 'star-line', 'TCP'],
      ['Drivers printer', 'star-line', 'TCP'],
      ['Front receipt 1', 'star-line', 'TCP'],
      ['Front receipt 2', 'star-line', 'TCP'],
    ]);
    expect(config.stations).toEqual(
      shopStations({
        makeLine: 'Make line printer',
        appetizers: 'Appetizers printer',
        drivers: 'Drivers printer',
      }),
    );
    expect(config.stations.every((s) => s.mode === 'PAPER')).toBe(true);
  });
});

describe('station keys', () => {
  it("matches a menu category's kitchenStation to a station name", () => {
    expect(stationKey('Make line')).toBe('make_line');
    expect(stationKey(' make_line ')).toBe('make_line');
    expect(stationKey('Make-Line!')).toBe('make_line');
    expect(stationKey('Drivers')).toBe(DRIVERS_STATION_KEY);
    expect(stationKey('')).toBe('');
  });
});

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('applying the printer file', () => {
  let db: Db;
  let locationId: string;
  const now = new Date('2026-11-10T08:00:00.000Z');
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_hardware_config'),
    });
    await resetAndMigrate(db);
    locationId = (
      await ensureLocation(db, {
        slug: 'hw_shop',
        name: 'Hardware shop',
        timeZone: 'America/Los_Angeles',
        cutoff: '04:00',
        ids: systemIdGen,
      })
    ).id;
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('adds printers, stations and routes, and a second run changes only what changed', async () => {
    const first = await applyHardwareConfig(db, {
      locationId,
      config: parseHardwareConfig(FILE),
      ids: systemIdGen,
      now,
    });
    expect(first).toMatchObject({
      printersAdded: ['Kitchen', 'Counter'],
      stationsAdded: ['Pizza line', 'Salads'],
      untouched: [],
    });
    const station = await db
      .selectFrom('kitchen_stations as s')
      .innerJoin('printers as p', 'p.id', 's.primary_printer_id')
      .innerJoin('printers as b', 'b.id', 's.backup_printer_id')
      .select(['s.mode', 'p.name as primary', 'b.name as backup'])
      .where('s.name', '=', 'Pizza line')
      .executeTakeFirstOrThrow();
    expect(station).toEqual({ mode: 'BOTH', primary: 'Kitchen', backup: 'Counter' });

    // The kitchen printer moved; salads now go to the pizza line too; nothing deleted.
    const changed = structuredClone(FILE);
    changed.printers[0] = { ...FILE.printers[0], host: '192.168.1.60' } as never;
    changed.stations[1] = {
      name: 'Salads',
      mode: 'KDS',
      routes: [{ type: 'CATEGORY', id: 'wraps' }],
    };
    const second = await applyHardwareConfig(db, {
      locationId,
      config: parseHardwareConfig({ printers: changed.printers, stations: [changed.stations[1]] }),
      ids: systemIdGen,
      now,
    });
    expect(second).toMatchObject({
      printersUpdated: ['Kitchen', 'Counter'],
      stationsUpdated: ['Salads'],
      untouched: ['station Pizza line'],
    });
    const kitchen = await db
      .selectFrom('printers')
      .select('host')
      .where('name', '=', 'Kitchen')
      .executeTakeFirstOrThrow();
    expect(kitchen.host).toBe('192.168.1.60');
    const routes = await db
      .selectFrom('routing_rules as r')
      .innerJoin('kitchen_stations as s', 's.id', 'r.station_id')
      .select(['r.target_id', 'r.enabled'])
      .where('s.name', '=', 'Salads')
      .orderBy('r.target_id')
      .execute();
    expect(routes).toEqual([
      { target_id: 'salads', enabled: false },
      { target_id: 'wraps', enabled: true },
    ]);
  });

  it('stores a printer’s own settings, and takes them off again when the file no longer has them', async () => {
    const entry = {
      name: 'Settings test',
      profile: 'escpos',
      transport: 'TCP',
      host: '192.168.1.77',
    };
    const load = (printer: object) =>
      applyHardwareConfig(db, {
        locationId,
        config: parseHardwareConfig({ printers: [printer], stations: [] }),
        ids: systemIdGen,
        now,
      });
    const stored = async () =>
      (
        await db
          .selectFrom('printers')
          .select('settings')
          .where('location_id', '=', locationId)
          .where('name', '=', 'Settings test')
          .executeTakeFirstOrThrow()
      ).settings;
    await load({ ...entry, drawer: { pin: 5, onMs: 120, offMs: 240 }, cut: 'full', feedLines: 2 });
    expect(await stored()).toEqual({
      drawer: { pin: 5, onMs: 120, offMs: 240 },
      cut: 'full',
      feedLines: 2,
    });
    await load({ ...entry, statusCheck: true });
    expect(await stored()).toEqual({ statusCheck: true });
    await load(entry);
    expect(await stored()).toEqual({});
  });

  it("keeps the file's station order (the first takes food no route names)", async () => {
    await applyHardwareConfig(db, {
      locationId,
      config: parseHardwareConfig({
        printers: FILE.printers,
        stations: [FILE.stations[1], FILE.stations[0]],
      }),
      ids: systemIdGen,
      now,
    });
    const order = await db
      .selectFrom('kitchen_stations')
      .select(['name', 'sort'])
      .where('location_id', '=', locationId)
      .where('name', 'in', ['Salads', 'Pizza line'])
      .orderBy('sort')
      .execute();
    expect(order).toEqual([
      { name: 'Salads', sort: 1 },
      { name: 'Pizza line', sort: 2 },
    ]);
  });

  it('Q-78 upgrade: loading the new example file switches off the old salads and sides routes', async () => {
    const shop = (
      await ensureLocation(db, {
        slug: 'hw_upgrade',
        name: 'Upgraded shop',
        timeZone: 'America/Los_Angeles',
        cutoff: '04:00',
        ids: systemIdGen,
      })
    ).id;
    const example = JSON.parse(
      readFileSync(new URL('../seed/shop-hardware.example.json', import.meta.url), 'utf8'),
    ) as { stations: { name: string; routes: { type: string; id?: string }[] }[] };
    // The file as it was before Q-78: salads and sides went to the Appetizers printer.
    const old = structuredClone(example);
    const appetizers = old.stations.find((s) => s.name === 'Appetizers');
    if (appetizers === undefined) throw new Error('no Appetizers station in the example');
    appetizers.routes.push({ type: 'CATEGORY', id: 'salads' }, { type: 'CATEGORY', id: 'sides' });
    const load = (file: unknown) =>
      applyHardwareConfig(db, {
        locationId: shop,
        config: parseHardwareConfig(file),
        ids: systemIdGen,
        now,
      });
    const routes = () =>
      db
        .selectFrom('routing_rules as r')
        .innerJoin('kitchen_stations as s', 's.id', 'r.station_id')
        .select(['r.target_id', 'r.enabled'])
        .where('s.location_id', '=', shop)
        .where('s.name', '=', 'Appetizers')
        .orderBy('r.target_id')
        .execute();
    await load(old);
    expect((await routes()).filter((r) => r.enabled).map((r) => r.target_id)).toEqual([
      'appetizers',
      'salads',
      'sandwiches',
      'sides',
    ]);
    await load(example);
    expect(await routes()).toEqual([
      { target_id: 'appetizers', enabled: true },
      { target_id: 'salads', enabled: false },
      { target_id: 'sandwiches', enabled: true },
      { target_id: 'sides', enabled: false },
    ]);
  });

  it('writes nothing when a station names a printer that does not exist', async () => {
    const before = await db.selectFrom('kitchen_stations').select('id').execute();
    await expect(
      applyHardwareConfig(db, {
        locationId,
        config: parseHardwareConfig({
          printers: [{ name: 'Bar', profile: 'escpos', transport: 'TCP', host: '10.0.0.9' }],
          stations: [
            { name: 'Bar line', mode: 'PAPER', printer: 'Nowhere', routes: [{ type: 'ALL' }] },
          ],
        }),
        ids: systemIdGen,
        now,
      }),
    ).rejects.toThrow(/no printer named "Nowhere"/);
    expect(await db.selectFrom('kitchen_stations').select('id').execute()).toHaveLength(
      before.length,
    );
    expect(
      await db.selectFrom('printers').select('id').where('name', '=', 'Bar').execute(),
    ).toHaveLength(0);
  });
});
