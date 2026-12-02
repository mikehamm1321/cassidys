import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LOG_LIMITS,
  RotatingLog,
  rotateFile,
  rotationSteps,
  trimFile,
  trimToLastLines,
} from './logs.mjs';

// An in-memory folder with Windows' rule: a file open for writing cannot be renamed.
function memoryFs({ locked = new Set() } = {}) {
  const files = new Map();
  const open = new Map();
  let nextFd = 1;
  const busy = (p) => {
    if (locked.has(p) || [...open.values()].includes(p))
      throw Object.assign(new Error(`EBUSY: ${p}`), { code: 'EBUSY' });
  };
  const missing = (p) => {
    if (!files.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  };
  return {
    files,
    open,
    fs: {
      size: (p) => (files.has(p) ? files.get(p).length : 0),
      exists: (p) => files.has(p),
      openAppend: (p) => {
        if (!files.has(p)) files.set(p, '');
        const fd = nextFd++;
        open.set(fd, p);
        return fd;
      },
      write: (fd, text) => files.set(open.get(fd), files.get(open.get(fd)) + text),
      close: (fd) => open.delete(fd),
      rename: (from, to) => {
        missing(from);
        busy(from);
        busy(to);
        files.set(to, files.get(from));
        files.delete(from);
      },
      unlink: (p) => {
        missing(p);
        busy(p);
        files.delete(p);
      },
      read: (p) => {
        missing(p);
        return files.get(p);
      },
      writeFile: (p, text) => {
        busy(p);
        files.set(p, text);
      },
    },
  };
}

test('run-logged writes a running program to a rotating log on this PC, and passes its exit code', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, readdirSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'run-logged-'));
  try {
    const log = join(dir, 'hub.log');
    // Two bursts with a pause between them, so the output reaches the log in at least two
    // pieces however the pipe hands it over (one piece would be one write: no rotation).
    const program =
      "const say = (from, to) => { for (let i = from; i < to; i++) console.log('line ' + String(i).padStart(4, '0')); }; say(0, 200); setTimeout(() => { say(200, 400); console.error('to stderr'); process.exitCode = 3; }, 400);";
    const r = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, 'run-logged.mjs'),
        '--log',
        log,
        '--max-bytes',
        '1000',
        '--keep',
        '10',
        '--',
        process.execPath,
        '-e',
        program,
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(r.status, 3, r.stderr);
    // 4,000 bytes at 1,000 a file. How many files depends on how the pipe cuts the output
    // (a piece bigger than the limit goes in whole), so the count is not fixed: at least one
    // rotation happened while the program ran, and nothing was dropped with --keep 10.
    const files = readdirSync(dir).sort();
    for (const f of ['hub.log', 'hub.log.1']) assert.ok(files.includes(f), f);
    assert.ok(files.length <= 6, files.join(', '));
    for (const f of files) assert.ok(readFileSync(join(dir, f)).length <= 1000 + 4096, f); // one pipe chunk over at most
    // Every line is there exactly once, in order, reading the files oldest first.
    const oldestFirst = [...files].sort((a, b) => {
      const n = (f) => (f === 'hub.log' ? 0 : Number(f.slice('hub.log.'.length)));
      return n(b) - n(a);
    });
    const lines = oldestFirst
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      .join('')
      .split(/\r?\n/)
      .filter((l) => l.startsWith('line '));
    assert.equal(lines.length, 400);
    lines.forEach((l, i) => assert.equal(l, `line ${String(i).padStart(4, '0')}`));
    // stdout and stderr are two pipes: their order in the log is not guaranteed.
    const all = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('');
    assert.match(all, /to stderr/);
    assert.match(all, /line 0399/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the limits: 20 MB, 10 old files, 5,000 lines', () => {
  assert.deepEqual(LOG_LIMITS, { maxBytes: 20 * 1024 * 1024, keep: 10, jsonlLines: 5000 });
});

test('rotation drops the oldest and moves each file up one', () => {
  assert.deepEqual(rotationSteps('hub.log', 3), [
    { op: 'unlink', path: 'hub.log.3' },
    { op: 'rename', from: 'hub.log.2', to: 'hub.log.3' },
    { op: 'rename', from: 'hub.log.1', to: 'hub.log.2' },
    { op: 'rename', from: 'hub.log', to: 'hub.log.1' },
  ]);
});

test('the hub log writer rotates while the hub runs, and keeps 10 old files', () => {
  const { files, fs } = memoryFs();
  const log = new RotatingLog('hub.log', { maxBytes: 100, keep: 10, fs });
  for (let i = 0; i < 300; i++) log.write(`${String(i).padStart(9, '0')}\n`); // 10 bytes each
  log.close();
  assert.ok(files.get('hub.log').length <= 100);
  for (let n = 1; n <= 10; n++)
    assert.ok(files.has(`hub.log.${String(n)}`), `hub.log.${String(n)}`);
  assert.ok(!files.has('hub.log.11'));
  // Nothing lost among what is kept: the newest lines, in order, across the files.
  const kept =
    [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => files.get(`hub.log.${String(n)}`)).join('') +
    files.get('hub.log');
  const lines = kept.trim().split('\n').map(Number);
  assert.equal(lines.at(-1), 299);
  for (let i = 1; i < lines.length; i++) assert.equal(lines[i], lines[i - 1] + 1);
});

test('one write bigger than the limit still goes in whole', () => {
  const { files, fs } = memoryFs();
  const log = new RotatingLog('hub.log', { maxBytes: 10, keep: 2, fs });
  log.write('a'.repeat(25));
  log.write('b');
  log.close();
  assert.equal(files.get('hub.log.1'), 'a'.repeat(25));
  assert.equal(files.get('hub.log'), 'b');
});

test('a log someone holds open is kept growing, never lost, and tried again later', () => {
  const locked = new Set(['hub.log.1']);
  const { files, fs } = memoryFs({ locked });
  const log = new RotatingLog('hub.log', { maxBytes: 50, keep: 3, fs });
  files.set('hub.log.1', 'old');
  for (let i = 0; i < 20; i++) log.write('0123456789');
  assert.equal(files.get('hub.log').length, 200); // could not rotate: all kept
  locked.clear();
  log.write('0123456789');
  assert.equal(files.get('hub.log'), '0123456789');
  assert.equal(files.get('hub.log.1').length, 200);
  log.close();
});

test('the hourly step rotates a file over the limit, and leaves a small or missing one', () => {
  const { files, fs } = memoryFs();
  files.set('releases.log', 'x'.repeat(30));
  assert.equal(rotateFile('releases.log', { maxBytes: 20, keep: 2, fs }), 'rotated');
  assert.equal(files.get('releases.log.1').length, 30);
  assert.ok(!files.has('releases.log'));
  files.set('releases.log', 'small');
  assert.equal(rotateFile('releases.log', { maxBytes: 20, keep: 2, fs }), 'small');
  assert.equal(rotateFile('gone.log', { maxBytes: 20, keep: 2, fs }), 'missing');
  const held = memoryFs({ locked: new Set(['busy.log']) });
  held.files.set('busy.log', 'x'.repeat(30));
  assert.equal(rotateFile('busy.log', { maxBytes: 20, keep: 2, fs: held.fs }), 'busy');
  assert.equal(held.files.get('busy.log').length, 30);
});

test('keeps the last 5,000 lines of a .jsonl log', () => {
  const text = Array.from({ length: 5003 }, (_, i) => `{"n":${String(i)}}`).join('\n') + '\n';
  const r = trimToLastLines(text, 5000);
  assert.equal(r.removed, 3);
  assert.ok(r.text.startsWith('{"n":3}\n'));
  assert.ok(r.text.endsWith('{"n":5002}\n'));
  assert.deepEqual(trimToLastLines('a\nb\n', 5000), { text: 'a\nb\n', removed: 0 });
  // A last line still being written (no newline yet) is kept as it is.
  assert.deepEqual(trimToLastLines('a\nb\nc', 2), { text: 'b\nc', removed: 1 });
  assert.deepEqual(trimToLastLines('', 5), { text: '', removed: 0 });
});

test('trimming replaces the file in one step, and gives up if it changed meanwhile', () => {
  const { files, fs } = memoryFs();
  files.set('alerts.jsonl', 'a\nb\nc\n');
  assert.deepEqual(trimFile('alerts.jsonl', { maxLines: 2, fs }), {
    result: 'trimmed',
    removed: 1,
  });
  assert.equal(files.get('alerts.jsonl'), 'b\nc\n');
  assert.ok(![...files.keys()].some((k) => k.endsWith('.trimming')));
  assert.deepEqual(trimFile('alerts.jsonl', { maxLines: 2, fs }), { result: 'small', removed: 0 });
  assert.deepEqual(trimFile('none.jsonl', { maxLines: 2, fs }), { result: 'missing', removed: 0 });
  // The monitor appended a line while we trimmed: leave it for the next run.
  files.set('alerts.jsonl', 'a\nb\nc\n');
  const appending = {
    ...fs,
    writeFile: (p, t) => {
      fs.writeFile(p, t);
      files.set('alerts.jsonl', files.get('alerts.jsonl') + 'd\n');
    },
  };
  assert.deepEqual(trimFile('alerts.jsonl', { maxLines: 2, fs: appending }), {
    result: 'changed',
    removed: 0,
  });
  assert.equal(files.get('alerts.jsonl'), 'a\nb\nc\nd\n');
  assert.ok(![...files.keys()].some((k) => k.endsWith('.trimming')));
});
