import { randomInt, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildEvidenceBundle,
  hasPersonalData,
  redactTechnicalText,
  type EvidenceIncident,
} from '@cassidys/domain';
import {
  DIAGNOSE_EXIT,
  evidenceWindow,
  filesForWindow,
  outputPath,
  parseDiagnoseArgs,
  rotationGeneration,
  type LogFile,
} from '../src/diagnose/plan';
import {
  forEachLine,
  lineTime,
  readAlerts,
  readLogWindow,
  readReleases,
  type DiagnoseFs,
} from '../src/diagnose/read';

const ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const MIN = 60_000;

describe('hub:diagnose arguments', () => {
  it('takes an id and the options, and skips the `--` pnpm passes on', () => {
    expect(parseDiagnoseArgs(['--', ID])).toEqual({
      ok: true,
      args: { incidentId: ID, minutes: 2, print: false },
    });
    expect(
      parseDiagnoseArgs([ID.toUpperCase(), '--out', '/tmp/x', '--minutes', '15', '--print']),
    ).toEqual({ ok: true, args: { incidentId: ID, out: '/tmp/x', minutes: 15, print: true } });
    expect(parseDiagnoseArgs(['--minutes', '0', ID])).toMatchObject({ args: { minutes: 0 } });
  });

  it('refuses what it cannot use, in a plain sentence', () => {
    for (const argv of [
      [],
      [ID, ID],
      [ID, '--out'],
      [ID, '--minutes', '-1'],
      [ID, '--minutes', '1.5'],
      [ID, '--minutes', '1441'],
      [ID, '--minutes', '--print'],
      [ID, '--verbose'],
    ]) {
      const r = parseDiagnoseArgs(argv);
      expect(r.ok, argv.join(' ')).toBe(false);
      if (!r.ok) expect(r.exit).toBe(DIAGNOSE_EXIT.usage);
    }
    // Not an id at all is an unknown incident (exit 2), as is a well-formed one not found.
    for (const bad of ['12', '../../etc/passwd', `${ID}x`]) {
      const r = parseDiagnoseArgs([bad]);
      expect(r).toMatchObject({ ok: false, exit: DIAGNOSE_EXIT.unknownIncident });
    }
  });

  it('writes to <folder>/incident-<id>.txt and nowhere else', () => {
    expect(outputPath('/logs/support', ID)).toBe(join('/logs/support', `incident-${ID}.txt`));
    expect(() => outputPath('/logs/support', '../x')).toThrow();
  });
});

describe('which log files can hold the window', () => {
  const T = Date.parse('2026-11-16T19:00:00Z');
  const window = evidenceWindow(T, T, 2);

  it('is the bundle’s window: around the incident, or around its end when it is long', () => {
    expect(window).toEqual({ start: T - 2 * MIN, end: T + 2 * MIN });
    expect(evidenceWindow(T, T + MIN, 2)).toEqual({ start: T - 2 * MIN, end: T + 3 * MIN });
    expect(evidenceWindow(T, T + 60 * MIN, 2)).toEqual({
      start: T + 58 * MIN,
      end: T + 62 * MIN,
    });
  });

  it('knows the rotated names', () => {
    expect(rotationGeneration('hub.log', 'hub.log')).toBe(0);
    expect(rotationGeneration('hub.log', 'hub.log.10')).toBe(10);
    expect(rotationGeneration('hub.log', 'hub.log.0')).toBeUndefined();
    expect(rotationGeneration('hub.log', 'hub.log.bak')).toBeUndefined();
    expect(rotationGeneration('hub.log', 'hub.log.1.writing')).toBeUndefined();
    expect(rotationGeneration('hub.log', 'printing.log')).toBeUndefined();
  });

  const file = (generation: number, mtime: number): LogFile => ({
    name: generation === 0 ? 'hub.log' : `hub.log.${String(generation)}`,
    generation,
    mtimeMs: mtime,
  });

  it('reads the current file when the window is recent', () => {
    const files = [file(0, T + 30 * MIN), file(1, T - 60 * MIN), file(2, T - 120 * MIN)];
    expect(filesForWindow(files, window).map((f) => f.name)).toEqual(['hub.log']);
  });

  it('reads the rotated file the window fell in, and the next one when it spans a rotation', () => {
    const inOld = [file(0, T + 300 * MIN), file(1, T + 60 * MIN), file(2, T - 60 * MIN)];
    expect(filesForWindow(inOld, window).map((f) => f.name)).toEqual(['hub.log.1']);
    const spanning = [file(0, T + 300 * MIN), file(1, T + 60 * MIN), file(2, T)];
    expect(filesForWindow(spanning, window).map((f) => f.name)).toEqual(['hub.log.2', 'hub.log.1']);
  });

  it('reads nothing when every file ended before the window', () => {
    expect(filesForWindow([file(0, T - 60 * MIN)], window)).toEqual([]);
  });
});

/** An in-memory DiagnoseFs that hands files out in small chunks and records what it opened. */
function memoryFs(files: Record<string, { text: string; mtimeMs?: number }>, chunk = 7) {
  const opened: string[] = [];
  const written: Record<string, string> = {};
  // The code under test joins paths with node:path (backslashes on Windows, where the hub
  // runs); the files below are written with '/', so both separators mean the same here.
  const norm = (p: string) => p.replace(/\\/g, '/');
  const fs: DiagnoseFs = {
    list: (rawDir) => {
      const dir = norm(rawDir);
      return Object.keys(files)
        .filter((p) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes('/'))
        .map((p) => p.slice(dir.length + 1));
    },
    stat: (rawPath) => {
      const f = files[norm(rawPath)];
      return f === undefined
        ? undefined
        : { size: Buffer.byteLength(f.text), mtimeMs: f.mtimeMs ?? 0 };
    },
    chunks: async function* (rawPath, start) {
      const path = norm(rawPath);
      opened.push(path);
      const bytes = Buffer.from(files[path]?.text ?? '');
      for (let i = start; i < bytes.length; i += chunk) {
        await Promise.resolve();
        yield bytes.subarray(i, Math.min(bytes.length, i + chunk));
      }
    },
    writeAtomic: (path, text) => {
      written[norm(path)] = text;
    },
  };
  return { fs, opened, written };
}

describe('bounded line reading', () => {
  it('splits lines across chunks, multi-byte characters included', async () => {
    const { fs } = memoryFs({ '/a': { text: 'één\r\ntwo\n\nthree' } }, 3);
    const lines: string[] = [];
    const r = await forEachLine(fs, '/a', {
      budgetBytes: 1000,
      onLine: (l) => {
        lines.push(l);
        return undefined;
      },
    });
    expect(lines).toEqual(['één', 'two', '', 'three']);
    expect(r).toMatchObject({ stopped: false, longLines: 0 });
  });

  it('stops at its byte budget and never hands on the line it cut', async () => {
    const { fs } = memoryFs({ '/a': { text: 'aaaa\nbbbb\ncccc\n' } });
    const lines: string[] = [];
    const r = await forEachLine(fs, '/a', {
      budgetBytes: 12,
      onLine: (l) => {
        lines.push(l);
        return undefined;
      },
    });
    expect(lines).toEqual(['aaaa', 'bbbb']);
    expect(r).toMatchObject({ stopped: true, bytes: 12 });
  });

  it('skips a line too long to hold, and the partial first line of a tail', async () => {
    const long = 'x'.repeat(70 * 1024);
    const { fs } = memoryFs({ '/a': { text: `ok\n${long}\nafter\n` } }, 4096);
    const lines: string[] = [];
    const r = await forEachLine(fs, '/a', {
      budgetBytes: 1e6,
      onLine: (l) => {
        lines.push(l);
        return undefined;
      },
    });
    expect(lines).toEqual(['ok', 'after']);
    expect(r.longLines).toBe(1);
    const tail: string[] = [];
    await forEachLine(fs, '/a', {
      start: 1,
      budgetBytes: 1e6,
      onLine: (l) => {
        tail.push(l);
        return undefined;
      },
    });
    expect(tail).toEqual(['after']);
  });

  it('reads the time of pino and text lines', () => {
    expect(lineTime('{"time":1763319600000,"msg":"x"}')).toEqual({
      ms: 1763319600000,
      exact: true,
    });
    expect(lineTime('{"at":"2026-11-16T19:00:00.000Z"}')).toEqual({
      ms: Date.parse('2026-11-16T19:00:00.000Z'),
      exact: true,
    });
    expect(lineTime('2026-11-16 19:00:00 printer ready')).toEqual({
      ms: Date.parse('2026-11-16T19:00:00Z'),
      exact: false,
    });
    expect(lineTime('    at render (x.js:1:2)')).toBeUndefined();
    expect(lineTime('{"msg":"no time"}')).toBeUndefined();
  });
});

describe('reading the hub logs for a window', () => {
  const T = Date.parse('2026-11-16T19:00:00Z');
  const window = evidenceWindow(T, T, 2);
  const pino = (ms: number, msg: string) => JSON.stringify({ level: 30, time: ms, msg });

  it('keeps lines near the window, opens only files that can overlap it', async () => {
    const { fs, opened } = memoryFs({
      '/logs/hub.log': {
        text: [pino(T - 60 * MIN, 'early'), pino(T + MIN, 'in'), 'no time here', ''].join('\n'),
        mtimeMs: T + 10 * MIN,
      },
      '/logs/hub.log.1': { text: pino(T - 200 * MIN, 'old'), mtimeMs: T - 100 * MIN },
      '/logs/hub.log.2': { text: pino(T - 300 * MIN, 'older'), mtimeMs: T - 200 * MIN },
      '/logs/other.txt': { text: 'x', mtimeMs: T },
    });
    const r = await readLogWindow(fs, '/logs', 'hub', window, { readBytes: 1e6, keepBytes: 1e6 });
    expect(r.lines).toEqual([pino(T + MIN, 'in')]);
    expect(r).toMatchObject({ linesOutsideWindow: 1, linesWithoutTime: 1, skippedFiles: 2 });
    expect(opened).toEqual(['/logs/hub.log']);
    expect(r.stoppedFor).toBeUndefined();
  });

  it('stops at the shared budgets and says which', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => pino(T + i * 1000, `line ${String(i)}`));
    const { fs } = memoryFs({
      '/logs/hub.log': { text: lines.join('\n'), mtimeMs: T + 10 * MIN },
      '/logs/printing.log': { text: lines.join('\n'), mtimeMs: T + 10 * MIN },
    });
    const budget = { readBytes: 500, keepBytes: 1e6 };
    const hub = await readLogWindow(fs, '/logs', 'hub', window, budget);
    expect(hub.stoppedFor).toBe('reading');
    expect(hub.lines.length).toBeGreaterThan(0);
    expect(hub.lines.length).toBeLessThan(50);
    const printing = await readLogWindow(fs, '/logs', 'printing', window, budget);
    expect(printing.lines).toEqual([]);
    expect(printing.stoppedFor).toBe('reading');
    const kept = await readLogWindow(fs, '/logs', 'hub', window, {
      readBytes: 1e6,
      keepBytes: 300,
    });
    expect(kept.stoppedFor).toBe('keeping');
    expect(kept.lines.join('\n').length).toBeLessThanOrEqual(300);
  });

  it('reads the end of alerts.jsonl and the completed releases', async () => {
    const alert = (i: number) =>
      JSON.stringify({ kind: 'FIRING', checkId: `c${String(i)}`, at: 'x' });
    const { fs } = memoryFs({
      '/a.jsonl': { text: [alert(1), 'not json', '[1]', alert(2), alert(3)].join('\n') },
      '/r.log.1': { text: '2026-10-01T10:00:00 upgrade from 1.0.0 to 1.1.0 done\n' },
      '/r.log': {
        text: '2026-11-01T10:00:00 upgrade from 1.1.0 to 1.2.0 started\n2026-11-01T10:05:00 upgrade from 1.1.0 to 1.2.0 done\n',
      },
    });
    const all = await readAlerts(fs, '/a.jsonl');
    expect(all.items.map((a) => a.checkId)).toEqual(['c1', 'c2', 'c3']);
    expect(all.unreadable).toBe(2);
    const tail = await readAlerts(fs, '/a.jsonl', alert(3).length + 2);
    expect(tail.items.map((a) => a.checkId)).toEqual(['c3']);
    expect(tail.tailOnly).toBe(true);
    expect((await readAlerts(fs, '/missing')).missing).toBe(true);
    const releases = await readReleases(fs, '/r.log');
    expect(releases.items).toEqual([
      '2026-10-01T10:00:00 upgrade from 1.0.0 to 1.1.0 done',
      '2026-11-01T10:05:00 upgrade from 1.1.0 to 1.2.0 done',
    ]);
  });
});

/**
 * The bundle's header prints the incident id. A UUID can hold a run of 10 or more digits; the
 * personal-data check must not take it for a phone number (or a card), or every bundle for
 * such an incident would be refused.
 */
describe('incident ids are not personal data', () => {
  const digits = (n: number) => Array.from({ length: n }, () => String(randomInt(10))).join('');
  const hex = '0123456789abcdef';
  const mostlyDigits = () =>
    randomUUID().replace(/[0-9a-f]/g, () =>
      randomInt(10) < 9 ? String(randomInt(10)) : (hex[randomInt(16)] ?? '0'),
    );
  const allDigits = () => `${digits(8)}-${digits(4)}-${digits(4)}-${digits(4)}-${digits(12)}`;
  const phoneShaped = [
    '21255512-3400-4000-8000-000000000000',
    '00000000-1212-5551-2340-000000000000',
    '00000000-0000-1212-5551-234000000000',
    '00000000-0000-0000-1212-555123400000',
    '00000000-0000-0000-0000-212555123400',
    '00000000-0000-0000-0000-002125551234',
    '12125551-2345-6789-0123-456789012345',
    '41111111-1111-1111-1111-111111111111',
    '83155501-4283-1555-0142-831555014283',
  ];

  it('the header line with the id passes for 30,000 random and digit-heavy ids', () => {
    const ids = [
      ...phoneShaped,
      ...Array.from({ length: 10_000 }, () => randomUUID()),
      ...Array.from({ length: 10_000 }, mostlyDigits),
      ...Array.from({ length: 10_000 }, allDigits),
    ];
    const flagged = ids.filter((id) => {
      const header = `Evidence bundle for support incident ${id}`;
      return hasPersonalData(header) || redactTechnicalText(id) !== id;
    });
    expect(flagged).toEqual([]);
  });

  it('a whole bundle for digit-only ids is not refused', () => {
    for (let i = 0; i < 200; i++) {
      const id = i < phoneShaped.length ? (phoneShaped[i] ?? '') : allDigits();
      const incident: EvidenceIncident = {
        id,
        source: 'MONITOR',
        kind: 'disk',
        severity: 'warning',
        status: 'OPEN',
        title: 'Disk low',
        detail: 'Disk low',
        app: null,
        appVersion: null,
        screen: null,
        firstAt: '2026-11-16T19:00:00.000Z',
        lastAt: '2026-11-16T19:00:00.000Z',
        count: 1,
        devices: [],
        deviceCount: 0,
        acknowledgedAt: null,
        acknowledgedBy: null,
        resolvedAt: null,
        resolvedBy: null,
        stack: null,
        componentStack: null,
        frozenMs: null,
        history: [],
        deviceNames: [],
      };
      const bundle = buildEvidenceBundle(
        { incident, now: '2026-11-16T19:05:00.000Z', hubVersion: '1.0.0' },
        { clean: redactTechnicalText, hasPersonalData },
      );
      expect(bundle.text).toContain(id);
    }
  });
});
