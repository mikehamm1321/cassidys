import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  newToken,
  StaffStore,
  SupportIncidentStore,
  tokenHash,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { DIAGNOSE_EXIT, type DiagnoseArgs } from '../src/diagnose/plan';
import { nodeDiagnoseFs, type DiagnoseFs } from '../src/diagnose/read';
import { readOnly, runDiagnose, type DiagnoseDeps } from '../src/diagnose/run';
import { freshTestDatabase, insertLocation, testBaseUrl } from './helpers/test-database';

/**
 * Support S0 `pnpm hub:diagnose`, end to end: an incident seeded through the store in a real
 * test database, real files in a temporary hub data folder, planted personal data and a key.
 */
const T0 = new Date('2026-11-16T19:00:00.000Z');
const ms = (seconds: number) => T0.getTime() + seconds * 1000;

// Planted. The key is put together at run time (the pre-commit secret scan).
const PHONE = '831-555-0142';
/**
 * The text without its ids. A bundle names its incident by a made-up id, and the folder it is
 * written to has one too; an id holds "555" (or "831", or "0142") by chance about once in
 * forty runs, which failed a check that looks for any piece of the phone number (seen in a
 * full check on 2026-11-23: incident 01a20804-c0bd-7555-...).
 */
const withoutIds = (text: string) =>
  text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>');
const PHONE_DIGITS = '8315550142';
const EMAIL = 'maria.lopez@example.com';
const STREET = '1234 Main Street';
const KEY = 'cpk' + '_' + 'Q'.repeat(32);
const planted = [
  PHONE,
  PHONE_DIGITS,
  '555-0142',
  '5550142',
  'maria.lopez',
  'example.com',
  STREET,
  'Main Street',
  KEY,
  'cpk_',
];

const pino = (seconds: number, record: Record<string, unknown>) =>
  JSON.stringify({ level: 30, time: ms(seconds), pid: 4242, hostname: 'HUB', ...record });

describe.skipIf(!testBaseUrl)('hub:diagnose end to end', () => {
  let db: Db;
  let incidentId = '';
  const loc = systemIdGen.next();
  const dir = mkdtempSync(join(tmpdir(), 'cassidys-diagnose-'));
  const logsDir = join(dir, 'logs');
  const paths = {
    logsDir,
    releasesLog: join(dir, 'releases.log'),
    monitorState: join(dir, 'repo-logs', 'monitor-state.json'),
    alertsLog: join(dir, 'repo-logs', 'alerts.jsonl'),
  };
  const setMtime = (path: string, at: number) => {
    utimesSync(path, new Date(at), new Date(at));
  };

  function writeHubFiles(extraHubLines: string[] = []) {
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(join(dir, 'repo-logs'), { recursive: true });
    const hub = [
      pino(-3600, { msg: 'OUTSIDE-BEFORE an hour early' }),
      // Inside the window: personal data in fields the allowlist drops, and in `msg` (kept, cleaned).
      pino(-30, {
        level: 50,
        msg: `lookup failed for ${PHONE} ${EMAIL} at ${STREET} with ${KEY}`,
        reqId: 'req-7',
        url: `/v1/customers/search?phone=${PHONE_DIGITS}&email=${EMAIL}`,
        statusCode: 500,
        customer: { name: 'Maria Lopez', phone: PHONE_DIGITS, email: EMAIL, address: STREET },
        apiKey: KEY,
        headers: { authorization: `Bearer ${'t'.repeat(40)}` },
        err: {
          type: 'TypeError',
          message: `bad phone ${PHONE}`,
          stack: `TypeError: x\n    at search (search.ts:10:2)`,
        },
      }),
      pino(10, { msg: 'INSIDE-MARKER request completed', statusCode: 200, responseTime: 12 }),
      ...extraHubLines,
      pino(3600, { msg: 'OUTSIDE-AFTER an hour late' }),
    ];
    writeFileSync(join(logsDir, 'hub.log'), `${hub.join('\n')}\n`);
    setMtime(join(logsDir, 'hub.log'), ms(3600));
    // Rotated before the incident: never opened.
    writeFileSync(join(logsDir, 'hub.log.1'), `${pino(0, { msg: 'ROTATED-OLD-MARKER' })}\n`);
    setMtime(join(logsDir, 'hub.log.1'), ms(-7200));
    writeFileSync(
      join(logsDir, 'printing.log'),
      `${pino(20, { msg: 'PRINTING-MARKER job printed', jobId: 'job-1', customerPhone: PHONE })}\n`,
    );
    setMtime(join(logsDir, 'printing.log'), ms(3600));
    writeFileSync(
      paths.alertsLog,
      [
        JSON.stringify({
          kind: 'FIRING',
          checkId: 'outbox',
          severity: 'warning',
          summary: `ALERT-IN call ${PHONE}`,
          since: T0.toISOString(),
          at: new Date(ms(30)).toISOString(),
        }),
        JSON.stringify({
          kind: 'FIRING',
          checkId: 'disk',
          severity: 'warning',
          summary: 'ALERT-OUT',
          since: T0.toISOString(),
          at: new Date(ms(-86400)).toISOString(),
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      paths.monitorState,
      JSON.stringify({
        alerts: {
          outbox: { severity: 'warning', since: T0.toISOString(), summary: 'Late', runs: 3 },
        },
      }),
    );
    // release.ps1 writes the hub's local time (Los Angeles): 08:00 there is 16:00Z.
    writeFileSync(
      paths.releasesLog,
      '2026-11-16T07:55:00 upgrade from 1.3.0 to 1.4.0 started\n2026-11-16T08:00:00 upgrade from 1.3.0 to 1.4.0 done\n',
    );
  }

  const deps = (args: Partial<DiagnoseArgs> = {}, extra: Partial<DiagnoseDeps> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const d: DiagnoseDeps = {
      args: { incidentId, minutes: 2, print: false, ...args },
      db,
      locationSlug: 'diag_shop',
      paths,
      fs: nodeDiagnoseFs,
      health: () =>
        Promise.resolve({
          status: 'ok',
          version: '1.4.0',
          checks: { database: 'ok' },
          internet: 'up',
          uptimeSeconds: 7200,
        }),
      fallbackVersion: () => '0.0.1',
      now: new Date(ms(300)),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      ...extra,
    };
    return { d, out, err };
  };
  const bundleFile = (folder = join(logsDir, 'support')) =>
    join(folder, `incident-${incidentId}.txt`);

  beforeAll(async () => {
    ({ db } = await freshTestDatabase('cassidys_test_worker_diagnose'));
    await insertLocation(db, { id: loc, slug: 'diag_shop', timeZone: 'America/Los_Angeles' });
    const device = { id: systemIdGen.next(), name: 'Front 1' };
    await new StaffStore(db).registerDevice({
      id: device.id,
      locationId: loc,
      kind: 'TERMINAL',
      name: device.name,
      tokenHash: tokenHash(newToken()),
      now: T0,
    });
    const store = new SupportIncidentStore(db, systemIdGen);
    await store.report(
      loc,
      device,
      [
        {
          app: 'POS',
          appVersion: '1.4.0',
          kind: 'CRASH',
          message: "Cannot read properties of undefined (reading 'price')",
          stack: [
            "TypeError: Cannot read properties of undefined (reading 'price')",
            '    at lineTotal (http://192.168.1.10:4000/pos/assets/index-DYkf516u.js:1234:5678)',
          ].join('\n'),
          screen: 'order',
          occurredAt: T0.toISOString(),
          count: 1,
        },
      ],
      T0,
    );
    incidentId = (await store.list(loc, 'all')).incidents[0]?.id ?? '';
    expect(incidentId).not.toBe('');
    writeHubFiles();
  });
  afterAll(async () => {
    await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes one cleaned bundle with the evidence of the window, and none of the planted data', async () => {
    const { d, out, err } = deps();
    expect(await runDiagnose(d)).toBe(DIAGNOSE_EXIT.ok);
    expect(err).toEqual([]);
    const text = readFileSync(bundleFile(), 'utf8');
    for (const p of planted) expect(text, p).not.toContain(p);
    expect(text).not.toContain('Maria');
    expect(text).not.toContain('t'.repeat(40));
    // The kept `msg` was cleaned, not dropped.
    expect(text).toContain('[phone removed]');
    expect(text).toContain('[email removed]');
    expect(text).toContain('[address removed]');
    expect(text).toContain('[secret removed]');
    expect(text).toContain('INSIDE-MARKER');
    expect(text).toContain('PRINTING-MARKER');
    expect(text).toContain('ALERT-IN');
    for (const marker of ['OUTSIDE-BEFORE', 'OUTSIDE-AFTER', 'ROTATED-OLD-MARKER', 'ALERT-OUT'])
      expect(text).not.toContain(marker);
    expect(text).toContain(`Evidence bundle for support incident ${incidentId}`);
    expect(text).toContain('Devices: 1 (Front 1)');
    expect(text).toContain('index-DYkf516u.js:1234:5678');
    expect(text).toContain('The incident began 3 hours after release 1.4.0.');
    expect(text).toContain('Internet: up');
    expect(out.at(-1)).toBe(`written: ${bundleFile()}`);
    expect(out.some((l) => l.startsWith(`bundle for incident ${incidentId}:`))).toBe(true);
    expect(out).toContain(
      'note: hub.log: read hub.log (1 older file outside the window not opened); 2 lines near the window kept',
    );
    // No temporary file is left next to it.
    expect(readdirSync(join(logsDir, 'support'))).toEqual([`incident-${incidentId}.txt`]);
    // --print shows the same text, and --out puts it elsewhere.
    const elsewhere = join(dir, 'elsewhere');
    const printed = deps({ out: elsewhere, print: true });
    expect(await runDiagnose(printed.d)).toBe(DIAGNOSE_EXIT.ok);
    expect(printed.out[0]).toBe(readFileSync(bundleFile(elsewhere), 'utf8').trimEnd());
  });

  it('writes the bundle for a number with two spaces between its groups, without the number', async () => {
    // S0i: the bundle used to clean, then fold the spaces to one, and its last check then
    // found "831 555 0142" and refused every bundle for that time window. Now the text is
    // reshaped first and cleaned after: the number is removed and the file is written.
    writeHubFiles([pino(15, { msg: 'call back 831  555  0142' })]);
    const folder = join(dir, 'two-spaces');
    const { d, err } = deps({ out: folder });
    expect(await runDiagnose(d)).toBe(DIAGNOSE_EXIT.ok);
    const text = readFileSync(bundleFile(folder), 'utf8');
    expect(text).toContain('call back [phone removed]');
    expect(withoutIds(text)).not.toMatch(/831|555|0142/);
    expect(withoutIds(err.join('\n'))).not.toMatch(/831|555|0142/);
    writeHubFiles();
  });

  it('refuses, writes nothing and says why without the text, when the last check flags a log line', async () => {
    writeHubFiles([pino(15, { msg: 'call back 831  555  0142' })]);
    const folder = join(dir, 'refused');
    const { d, out, err } = deps(
      { out: folder },
      { hasPersonalData: (t) => t.includes('call back') },
    );
    const code = await runDiagnose(d);
    expect(code).toBe(DIAGNOSE_EXIT.refused);
    expect(existsSync(folder)).toBe(false);
    expect(out).toEqual([]);
    const said = err.join('\n');
    expect(said).toMatch(/NOT written/);
    expect(said).toMatch(/personal data/);
    expect(said).toMatch(/Where: Logs/);
    expect(withoutIds(said)).not.toMatch(/831|555|0142|call back/);
    writeHubFiles();
  });

  it('refuses with any detector that flags something (injected), and writes nothing', async () => {
    const folder = join(dir, 'refused-fake');
    const { d, err } = deps({ out: folder }, { hasPersonalData: (t) => t.includes('Front 1') });
    expect(await runDiagnose(d)).toBe(DIAGNOSE_EXIT.refused);
    expect(existsSync(folder)).toBe(false);
    expect(err.join('\n')).toMatch(/Where: Incident/);
    expect(err.join('\n')).not.toContain('Front 1');
  });

  it('works without the hub answering and without the monitor’s files', async () => {
    const folder = join(dir, 'bare');
    const { d, out } = deps(
      { out: folder },
      {
        health: () => Promise.reject(new Error('ECONNREFUSED')),
        paths: {
          ...paths,
          alertsLog: join(dir, 'none.jsonl'),
          monitorState: join(dir, 'none.json'),
          releasesLog: join(dir, 'none.log'),
        },
      },
    );
    expect(await runDiagnose(d)).toBe(DIAGNOSE_EXIT.ok);
    const text = readFileSync(bundleFile(folder), 'utf8');
    expect(text).toContain('Health: not collected.');
    expect(text).toContain('Hub version now: 0.0.1');
    expect(out).toContain('note: hub health: no answer (the hub may be stopped); left out');
    expect(out).toContain('note: alerts.jsonl: not found');
  });

  it('says so when a byte budget stopped the reading', async () => {
    const folder = join(dir, 'budget');
    const { d, out } = deps({ out: folder }, { budgets: { logReadBytes: 600 } });
    expect(await runDiagnose(d)).toBe(DIAGNOSE_EXIT.ok);
    expect(out.some((l) => l.includes('stopped reading at the byte budget'))).toBe(true);
  });

  it('an unknown id is a plain sentence and exit 2; no database is exit 3; no location exit 4', async () => {
    const unknown = deps({ incidentId: randomUUID() });
    expect(await runDiagnose(unknown.d)).toBe(DIAGNOSE_EXIT.unknownIncident);
    expect(DIAGNOSE_EXIT.unknownIncident).toBe(2);
    expect(unknown.err).toEqual([
      'There is no incident with that id at this shop. Copy the id from the Support tab.',
    ]);

    const dead = createDb({ connectionString: 'postgres://nobody:x@127.0.0.1:1/none', max: 1 });
    try {
      const down = deps({}, { db: dead });
      expect(await runDiagnose(down.d)).toBe(DIAGNOSE_EXIT.noDatabase);
      expect(DIAGNOSE_EXIT.noDatabase).toBe(3);
      expect(down.err[0]).toMatch(/^The hub database does not answer/);
    } finally {
      await dead.destroy();
    }
    expect(await runDiagnose(deps({}, { db: undefined }).d)).toBe(DIAGNOSE_EXIT.noDatabase);
    const other = deps({}, { locationSlug: 'nowhere' });
    expect(await runDiagnose(other.d)).toBe(DIAGNOSE_EXIT.noLocation);
  });

  it('never writes to the database: its reads run in a READ ONLY transaction', async () => {
    await expect(
      readOnly(db, (trx) => insertLocation(trx, { id: systemIdGen.next(), slug: 'never' })),
    ).rejects.toMatchObject({ code: '25006' });
    const before = await db.selectFrom('support_incident_events').select('id').execute();
    const { d } = deps({ out: join(dir, 'ro') });
    expect(await runDiagnose(d)).toBe(DIAGNOSE_EXIT.ok);
    const after = await db.selectFrom('support_incident_events').select('id').execute();
    expect(after).toEqual(before);
  });

  it('writes nothing when the write itself fails part way (atomic)', async () => {
    const failing: DiagnoseFs = {
      ...nodeDiagnoseFs,
      writeAtomic: () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      },
    };
    const { d, err } = deps({ out: join(dir, 'full') }, { fs: failing });
    expect(await runDiagnose(d)).toBe(DIAGNOSE_EXIT.writeFailed);
    expect(err[0]).toMatch(/could not be written .*\(ENOSPC\)/);
  });
});
