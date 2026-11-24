import type { IdGen } from '@cassidys/domain';
import { parsePrinterSettings } from '@cassidys/printing';
import type { Db } from '../db';
import { isDriversStation, stationKey } from './shop-stations';

/**
 * M10-T03b: the shop's printers and kitchen stations from one file, at install (there is no
 * settings screen; printer-failure.md). Applying is repeatable: entries are matched by name,
 * updated or added; anything in the database but not in the file is left as it is and named
 * in the result. Nothing is deleted. Stations keep the file's order (the first also takes food
 * no route names); a station named "Drivers" prints the driver's receipt and needs no routes
 * (shop-stations.ts; the shop's example: seed/shop-hardware.example.json).
 *
 * {
 *   "printers": [{ "name": "Kitchen", "profile": "escpos", "transport": "TCP",
 *                  "host": "192.168.1.50", "port": 9100, "columns": 48, "widthDots": 576 }],
 *   "stations": [{ "name": "Kitchen", "mode": "BOTH", "printer": "Kitchen",
 *                  "backup": null, "routes": [{ "type": "ALL" }] }]
 * }
 */
export interface PrinterConfig {
  name: string;
  profile: 'escpos' | 'star-line' | 'starprnt' | 'star-graphic';
  transport: 'TCP' | 'WINDOWS';
  host?: string;
  port?: number;
  queueName?: string;
  columns?: number;
  widthDots?: number;
  enabled?: boolean;
  /** Per-printer settings (packages/printing `PrinterSettings`); absent: the usual values. */
  drawer?: { pin: 2 | 5; onMs: number; offMs: number };
  cut?: 'partial' | 'full' | 'none';
  feedLines?: number;
  statusCheck?: boolean;
}
export interface StationConfig {
  name: string;
  mode: 'PAPER' | 'KDS' | 'BOTH';
  printer?: string | null;
  backup?: string | null;
  enabled?: boolean;
  routes: ({ type: 'ALL' } | { type: 'ITEM' | 'CATEGORY'; id: string })[];
}
export interface HardwareConfig {
  printers: PrinterConfig[];
  stations: StationConfig[];
}

export class HardwareConfigError extends Error {}

const PROFILES = ['escpos', 'star-line', 'starprnt', 'star-graphic'] as const;
const HOST =
  /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$|^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9-]{1,63})*$/;

/** Checks a parsed file; every problem is listed (by entry name) before anything is written. */
export function parseHardwareConfig(raw: unknown): HardwareConfig {
  const problems: string[] = [];
  const obj = (raw ?? {}) as { printers?: unknown; stations?: unknown };
  // An empty or non-object entry is listed as a problem, never a crash (review finding).
  const entries = (list: unknown, what: string) =>
    (Array.isArray(list) ? (list as unknown[]) : []).map((e, i) => {
      if (typeof e === 'object' && e !== null && !Array.isArray(e))
        return e as Record<string, unknown>;
      problems.push(`${what} ${String(i + 1)}: not an entry`);
      return {};
    });
  const printers = entries(obj.printers, 'printer');
  const stations = entries(obj.stations, 'station');
  if (!Array.isArray(obj.printers)) problems.push('"printers" must be a list');
  if (!Array.isArray(obj.stations)) problems.push('"stations" must be a list');
  const text = (v: unknown, max = 60) =>
    typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max ? v.trim() : undefined;
  const int = (v: unknown, lo: number, hi: number) =>
    typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

  const outPrinters: PrinterConfig[] = [];
  const printerNames = new Set<string>();
  printers.forEach((p, i) => {
    const name = text(p['name']);
    const label = name ?? `printer ${String(i + 1)}`;
    if (name === undefined) problems.push(`${label}: a name of 1 to 60 characters`);
    else if (printerNames.has(name)) problems.push(`${label}: named twice`);
    else printerNames.add(name);
    const profile = p['profile'];
    if (!PROFILES.includes(profile as never))
      problems.push(`${label}: profile is one of ${PROFILES.join(', ')}`);
    const transport = p['transport'];
    if (transport !== 'TCP' && transport !== 'WINDOWS')
      problems.push(`${label}: transport is TCP or WINDOWS`);
    if (transport === 'TCP') {
      if (typeof p['host'] !== 'string' || !HOST.test(p['host']))
        problems.push(`${label}: a network printer needs its host (an IP address or name)`);
      else if (notAPrinterAddress(p['host']))
        problems.push(`${label}: ${p['host']} is not a printer on the shop network`);
      if (p['port'] !== undefined && !int(p['port'], 1, 65535))
        problems.push(`${label}: port is 1 to 65535`);
      if (p['queueName'] !== undefined)
        problems.push(`${label}: a network printer has no queueName`);
    }
    if (transport === 'WINDOWS') {
      if (text(p['queueName'], 200) === undefined)
        problems.push(`${label}: a Windows printer needs its queueName`);
      // A share name would make the hub open a network connection with its Windows login.
      else if (/^[\\/]{2}/.test(String(p['queueName']).trim()))
        problems.push(`${label}: use the printer's local queue name, not a network share`);
      if (p['host'] !== undefined) problems.push(`${label}: a Windows printer has no host`);
    }
    if (p['columns'] !== undefined && !int(p['columns'], 16, 96))
      problems.push(`${label}: columns is 16 to 96`);
    if (p['widthDots'] !== undefined && !int(p['widthDots'], 128, 2048))
      problems.push(`${label}: widthDots is 128 to 2048`);
    if (p['enabled'] !== undefined && typeof p['enabled'] !== 'boolean')
      problems.push(`${label}: enabled is true or false`);
    // What the printer's own manual decides (2026-11-23). Each is refused where the code
    // could not honour it, so a setting in the file is never silently ignored.
    const mine = parsePrinterSettings(p);
    for (const problem of mine.problems) problems.push(`${label}: ${problem}`);
    if (mine.settings.drawer !== undefined && profile !== 'escpos')
      problems.push(
        `${label}: drawer is for an escpos printer; a Star printer's pulse is set in the printer`,
      );
    if (mine.settings.statusCheck === true && (profile !== 'escpos' || transport !== 'TCP'))
      problems.push(`${label}: statusCheck is for an escpos printer on the network (TCP)`);
    outPrinters.push(p as unknown as PrinterConfig);
  });

  const outStations: StationConfig[] = [];
  const stationNames = new Set<string>();
  const stationKeys = new Map<string, string>();
  stations.forEach((s, i) => {
    const name = text(s['name']);
    const label = name ?? `station ${String(i + 1)}`;
    if (name === undefined) problems.push(`${label}: a name of 1 to 60 characters`);
    else if (stationNames.has(name)) problems.push(`${label}: named twice`);
    else {
      stationNames.add(name);
      // "Make line" and "make_line" are one station to the menu's kitchenStation field.
      const same = stationKeys.get(stationKey(name));
      if (same !== undefined) problems.push(`${label}: the same name as station ${same}`);
      else stationKeys.set(stationKey(name), name);
    }
    const drivers = name !== undefined && isDriversStation({ name });
    const mode = s['mode'];
    if (mode !== 'PAPER' && mode !== 'KDS' && mode !== 'BOTH')
      problems.push(`${label}: mode is PAPER, KDS or BOTH`);
    if (drivers && mode === 'KDS')
      problems.push(`${label}: the drivers station prints the driver's receipt: mode PAPER`);
    for (const key of ['printer', 'backup'] as const) {
      const ref = s[key];
      if (ref !== undefined && ref !== null && typeof ref !== 'string')
        problems.push(`${label}: ${key} is a printer name`);
    }
    if (mode !== 'KDS' && (typeof s['printer'] !== 'string' || s['printer'] === ''))
      problems.push(`${label}: a ${String(mode)} station needs its printer`);
    if (typeof s['printer'] === 'string' && s['printer'] === s['backup'])
      problems.push(`${label}: the backup must be another printer`);
    // The drivers station gets every delivery order whatever its routes: [] is fine there.
    if (!Array.isArray(s['routes']) || (s['routes'].length === 0 && !drivers))
      problems.push(`${label}: routes lists what goes there (at least { "type": "ALL" })`);
    else {
      const seen = new Set<string>();
      (s['routes'] as unknown[]).forEach((entry, k) => {
        const r = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<
          string,
          unknown
        >;
        const type = r['type'];
        const key = `${String(type)}|${typeof r['id'] === 'string' ? r['id'].trim() : ''}`;
        if (seen.has(key)) problems.push(`${label} route ${String(k + 1)}: listed twice`);
        seen.add(key);
        if (type === 'ALL') {
          if (r['id'] !== undefined)
            problems.push(`${label} route ${String(k + 1)}: ALL has no id`);
        } else if (type === 'ITEM' || type === 'CATEGORY') {
          if (text(r['id'], 100) === undefined)
            problems.push(`${label} route ${String(k + 1)}: ${type} needs the menu id`);
        } else problems.push(`${label} route ${String(k + 1)}: type is ALL, ITEM or CATEGORY`);
      });
    }
    if (s['enabled'] !== undefined && typeof s['enabled'] !== 'boolean')
      problems.push(`${label}: enabled is true or false`);
    outStations.push(s as unknown as StationConfig);
  });
  if (problems.length > 0)
    throw new HardwareConfigError(`The printer file has problems:\n- ${problems.join('\n- ')}`);
  return { printers: outPrinters, stations: outStations };
}

export interface HardwareApplyResult {
  printersAdded: string[];
  printersUpdated: string[];
  stationsAdded: string[];
  stationsUpdated: string[];
  /** In the database but not in the file: left as they are. */
  untouched: string[];
}

/** Writes a checked file in one transaction (all or nothing). */
export async function applyHardwareConfig(
  db: Db,
  input: { locationId: string; config: HardwareConfig; ids: IdGen; now: Date },
): Promise<HardwareApplyResult> {
  const { locationId, config, ids, now } = input;
  const result: HardwareApplyResult = {
    printersAdded: [],
    printersUpdated: [],
    stationsAdded: [],
    stationsUpdated: [],
    untouched: [],
  };
  return db.transaction().execute(async (trx) => {
    const existingPrinters = await trx
      .selectFrom('printers')
      .select(['id', 'name'])
      .where('location_id', '=', locationId)
      .forUpdate()
      .execute();
    const printerId = new Map<string, string>();
    for (const p of existingPrinters) {
      if (printerId.has(p.name))
        throw new HardwareConfigError(
          `Two printers are already named "${p.name}"; rename one before applying the file`,
        );
      printerId.set(p.name, p.id);
    }
    for (const p of config.printers) {
      const name = p.name.trim();
      const values = {
        profile: p.profile,
        transport: p.transport,
        host: p.transport === 'TCP' ? (p.host ?? null) : null,
        port: p.port ?? 9100,
        queue_name: p.transport === 'WINDOWS' ? (p.queueName ?? null) : null,
        columns: p.columns ?? 48,
        width_dots: p.widthDots ?? 576,
        // The whole of it each time: a setting taken out of the file is taken off the printer.
        settings: JSON.stringify(
          parsePrinterSettings(p as unknown as Record<string, unknown>).settings,
        ),
        enabled: p.enabled ?? true,
        updated_at: now,
      };
      const id = printerId.get(name);
      if (id !== undefined) {
        await trx.updateTable('printers').set(values).where('id', '=', id).execute();
        result.printersUpdated.push(name);
      } else {
        const newId = ids.next();
        await trx
          .insertInto('printers')
          .values({ id: newId, location_id: locationId, name, created_at: now, ...values })
          .execute();
        printerId.set(name, newId);
        result.printersAdded.push(name);
      }
    }
    const inFile = new Set(config.printers.map((p) => p.name.trim()));
    for (const p of existingPrinters)
      if (!inFile.has(p.name)) result.untouched.push(`printer ${p.name}`);

    const existingStations = await trx
      .selectFrom('kitchen_stations')
      .select(['id', 'name'])
      .where('location_id', '=', locationId)
      .forUpdate()
      .execute();
    const stationId = new Map(existingStations.map((s) => [s.name, s.id]));
    const ref = (name: string | null | undefined, station: string) => {
      if (name === undefined || name === null) return null;
      const id = printerId.get(name);
      if (id === undefined) throw new HardwareConfigError(`${station}: no printer named "${name}"`);
      return id;
    };
    for (const [index, s] of config.stations.entries()) {
      const name = s.name.trim();
      const values = {
        mode: s.mode,
        primary_printer_id: ref(s.printer, name),
        backup_printer_id: ref(s.backup, name),
        enabled: s.enabled ?? true,
        // The file's order: the first station also takes food no route names (routing.ts).
        sort: index + 1,
        updated_at: now,
      };
      let id = stationId.get(name);
      if (id !== undefined) {
        await trx.updateTable('kitchen_stations').set(values).where('id', '=', id).execute();
        result.stationsUpdated.push(name);
      } else {
        id = ids.next();
        await trx
          .insertInto('kitchen_stations')
          .values({ id, location_id: locationId, name, created_at: now, ...values })
          .execute();
        result.stationsAdded.push(name);
      }
      // The station's routes are exactly the file's: others are switched off, never deleted.
      const rules = await trx
        .selectFrom('routing_rules')
        .select(['id', 'target_type', 'target_id'])
        .where('location_id', '=', locationId)
        .where('station_id', '=', id)
        .execute();
      const wanted = s.routes.map((r) => ({
        type: r.type,
        target: r.type === 'ALL' ? null : r.id.trim(),
      }));
      for (const rule of rules) {
        const keep = wanted.some((w) => w.type === rule.target_type && w.target === rule.target_id);
        await trx
          .updateTable('routing_rules')
          .set({ enabled: keep })
          .where('id', '=', rule.id)
          .execute();
      }
      for (const w of wanted)
        if (!rules.some((r) => r.target_type === w.type && r.target_id === w.target))
          await trx
            .insertInto('routing_rules')
            .values({
              id: ids.next(),
              location_id: locationId,
              station_id: id,
              target_type: w.type,
              target_id: w.target,
              enabled: true,
              created_at: now,
            })
            .execute();
    }
    const stationsInFile = new Set(config.stations.map((s) => s.name.trim()));
    for (const s of existingStations)
      if (!stationsInFile.has(s.name)) result.untouched.push(`station ${s.name}`);
    return result;
  });
}

/** Loopback, unspecified, link-local and multicast addresses are never a shop printer. */
function notAPrinterAddress(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const m = /^(\d+)\.(\d+)\./.exec(h);
  if (m === null) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 127 || a === 0 || (a === 169 && b === 254) || a >= 224;
}
