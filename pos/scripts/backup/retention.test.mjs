import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  backupKind,
  HOLD_STATUS_FILE,
  parseKeepAllHours,
  planRetention,
  pruneBackups,
  removeStalePartials,
  RETENTION,
  stalePartials,
} from './retention.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const now = Date.parse('2026-11-15T12:00:00Z');
const stamp = (ms) =>
  new Date(ms).toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19) + 'Z';
const dumpAt = (ageMs, prefix = '') => ({
  name: `${prefix}cassidys_${stamp(now - ageMs)}.dump`,
  mtimeMs: now - ageMs,
});
const names = (list) => list.map((x) => x.name).sort();

test('knows which files are backups of this database, and which are protected', () => {
  assert.equal(backupKind('cassidys_2026-11-15_10-00-00Z.dump', 'cassidys'), 'regular');
  assert.equal(
    backupKind('pre-upgrade-cassidys_2026-11-15_10-00-00Z.dump', 'cassidys'),
    'protected',
  );
  assert.equal(
    backupKind('pre-restore-cassidys_2026-11-15_10-00-00Z.dump', 'cassidys'),
    'protected',
  );
  for (const other of [
    'cassidys_2026-11-15_10-00-00Z.dump.sha256',
    'cassidys_2026-11-15_10-00-00Z.dump.partial',
    'cassidys_drill_2026-11-15_10-00-00Z.dump.sealed',
    'other_2026-11-15_10-00-00Z.dump',
    'pre-upgrade-other_2026-11-15_10-00-00Z.dump',
    'drill-log.jsonl',
  ])
    assert.equal(backupKind(other, 'cassidys'), undefined, other);
});

test('keeps everything from the last 48 hours, one an hour to 7 days, one a day to 30 days', () => {
  const entries = [];
  // Every 5 minutes for 40 days.
  for (let age = 0; age <= 40 * DAY; age += 5 * MIN) entries.push(dumpAt(age));
  const plan = planRetention(entries, 'cassidys', now);
  assert.equal(plan.held, undefined);
  const kept = plan.keep.map(
    (k) =>
      now - Date.parse(k.name.slice(9, 19) + 'T' + k.name.slice(20, 28).replace(/-/g, ':') + 'Z'),
  );
  const within = (lo, hi) => kept.filter((a) => a > lo && a <= hi).length;
  assert.equal(kept.filter((a) => a <= 48 * HOUR).length, 48 * 12 + 1); // all of them, both ends
  assert.equal(within(48 * HOUR, 7 * DAY), 5 * 24); // one an hour
  // One a UTC day: the rest of the day 7 days ago, 22 whole days, the start of day 30.
  assert.equal(within(7 * DAY, 30 * DAY), 24);
  assert.equal(within(30 * DAY, Infinity), 0);
  assert.equal(plan.keep.length + plan.delete.length, entries.length);
});

test('pre-upgrade and pre-restore dumps stay 30 days, then go like any other', () => {
  const entries = [
    dumpAt(0),
    dumpAt(3 * DAY + 7 * MIN, 'pre-upgrade-'),
    dumpAt(3 * DAY + 9 * MIN), // same hour as a regular one below: the regular one is pruned
    dumpAt(3 * DAY + 2 * MIN),
    dumpAt(29 * DAY, 'pre-restore-'),
    dumpAt(31 * DAY, 'pre-upgrade-'),
  ];
  const plan = planRetention(entries, 'cassidys', now);
  assert.ok(names(plan.keep).includes(entries[1].name));
  assert.ok(names(plan.keep).includes(entries[4].name));
  assert.ok(names(plan.delete).includes(entries[5].name));
  // In the hour of 3 days ago: the newest regular dump is kept, the older one goes.
  assert.ok(names(plan.keep).includes(entries[3].name));
  assert.ok(names(plan.delete).includes(entries[2].name));
});

test('never deletes the newest backup, whatever its age', () => {
  const plan = planRetention([dumpAt(20 * HOUR), dumpAt(60 * DAY)], 'cassidys', now);
  assert.deepEqual(names(plan.delete), [dumpAt(60 * DAY).name]);
  const pre = planRetention([dumpAt(20 * HOUR), dumpAt(0, 'pre-restore-')], 'cassidys', now);
  assert.equal(pre.delete.length, 0);
});

test('deletes nothing when the newest backup is over 24 hours old: something is wrong', () => {
  const entries = [dumpAt(25 * HOUR), dumpAt(40 * DAY), dumpAt(50 * DAY)];
  const plan = planRetention(entries, 'cassidys', now);
  assert.equal(plan.delete.length, 0);
  assert.match(plan.held, /newest backup .* is 25 hours old/);
  // A fresh pre-upgrade dump does not hide that the regular backups stopped.
  const masked = planRetention([...entries, dumpAt(0, 'pre-upgrade-')], 'cassidys', now);
  assert.equal(masked.delete.length, 0);
  // And no regular backup at all: nothing is deleted.
  assert.equal(planRetention([dumpAt(40 * DAY, 'pre-upgrade-')], 'cassidys', now).delete.length, 0);
});

test('reads the time from the name, not the file date (a copied file keeps its place)', () => {
  const copied = { ...dumpAt(10 * DAY), mtimeMs: now };
  const plan = planRetention(
    [dumpAt(0), copied, { ...dumpAt(10 * DAY + 30 * MIN), mtimeMs: now }],
    'cassidys',
    now,
  );
  assert.equal(plan.delete.length, 1); // one a day at 10 days old, so the older of the two goes
  assert.equal(plan.delete[0].name, dumpAt(10 * DAY + 30 * MIN).name);
});

test('the 48-hour window is a setting, at least 1 hour and under 7 days', () => {
  assert.equal(parseKeepAllHours(undefined), RETENTION.keepAllHours);
  assert.equal(parseKeepAllHours('12'), 12);
  for (const bad of ['0', '-1', '1.5', 'x', '168', '200', ''])
    assert.throws(() => parseKeepAllHours(bad), /--keep-all-hours/);
  const entries = [];
  for (let age = 0; age <= 30 * HOUR; age += 5 * MIN) entries.push(dumpAt(age));
  const plan = planRetention(entries, 'cassidys', now, { ...RETENTION, keepAllHours: 12 });
  assert.equal(plan.keep.length, 12 * 12 + 1 + 18); // 12 h of all, then one an hour
});

// A tiny seeded generator, so a failing case can be replayed.
function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
function randomBackups(rand) {
  const out = new Map();
  const n = 1 + Math.floor(rand() * 400);
  for (let i = 0; i < n; i++) {
    const age =
      Math.floor(rand() * (rand() < 0.5 ? 3 * DAY : 45 * DAY)) - (rand() < 0.02 ? HOUR : 0);
    const r = rand();
    const prefix = r < 0.05 ? 'pre-upgrade-' : r < 0.08 ? 'pre-restore-' : '';
    const e = dumpAt(Math.floor(age / 1000) * 1000, prefix);
    out.set(e.name, e);
  }
  out.set('drill-log.jsonl', { name: 'drill-log.jsonl', mtimeMs: now });
  out.set('other_2026-01-01_00-00-00Z.dump', {
    name: 'other_2026-01-01_00-00-00Z.dump',
    mtimeMs: 0,
  });
  return [...out.values()];
}

test('properties over 500 random backup folders', () => {
  for (let seed = 1; seed <= 500; seed++) {
    const rand = random(seed);
    const entries = randomBackups(rand);
    const plan = planRetention(entries, 'cassidys', now);
    const why = `seed ${String(seed)}`;
    const ours = entries.filter((e) => backupKind(e.name, 'cassidys') !== undefined);
    // Every backup is either kept or deleted, nothing else is touched.
    assert.deepEqual([...names(plan.keep), ...names(plan.delete)].sort(), names(ours), why);
    // Never the newest.
    const newest = ours.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a), ours[0]);
    if (newest) assert.ok(!names(plan.delete).includes(newest.name), why);
    // Nothing under 48 hours, no protected dump under 30 days.
    for (const d of plan.delete) {
      const e = entries.find((x) => x.name === d.name);
      assert.ok(now - e.mtimeMs > 48 * HOUR, `${why}: ${d.name}`);
      if (backupKind(d.name, 'cassidys') === 'protected')
        assert.ok(now - e.mtimeMs > 30 * DAY, why);
    }
    // Idempotent: what is kept is kept again.
    const again = planRetention(
      entries.filter((e) => !names(plan.delete).includes(e.name)),
      'cassidys',
      now,
    );
    assert.equal(again.delete.length, 0, why);
  }
});

function fakeFolder(entries) {
  const files = new Map();
  for (const e of entries) {
    files.set(e.name, e.mtimeMs);
    if (e.name.endsWith('.dump')) files.set(`${e.name}.sha256`, e.mtimeMs);
  }
  const deleted = [];
  return {
    deleted,
    files,
    fs: {
      readdir: () => [...files.keys()],
      mtimeMs: (name) => files.get(name),
      unlink: (name) => {
        if (!files.has(name)) {
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
        files.delete(name);
        deleted.push(name);
      },
    },
  };
}

test('a dry run lists what a real run deletes, and deletes nothing itself', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const entries = randomBackups(random(seed));
    const dry = fakeFolder(entries);
    const listed = pruneBackups({ fs: dry.fs, database: 'cassidys', nowMs: now, dryRun: true });
    assert.equal(dry.deleted.length, 0);
    const real = fakeFolder(entries);
    const done = pruneBackups({ fs: real.fs, database: 'cassidys', nowMs: now });
    assert.deepEqual(names(done.delete), names(listed.delete));
    const expected = names(listed.delete)
      .flatMap((n) => [n, `${n}.sha256`])
      .sort();
    assert.deepEqual([...real.deleted].sort(), expected, `seed ${String(seed)}`);
    // Run again: nothing more goes.
    assert.equal(pruneBackups({ fs: real.fs, database: 'cassidys', nowMs: now }).delete.length, 0);
  }
});

test('a dump that cannot be deleted is reported and the rest go on', () => {
  const folder = fakeFolder([dumpAt(0), dumpAt(40 * DAY), dumpAt(41 * DAY)]);
  const locked = dumpAt(40 * DAY).name;
  const unlink = folder.fs.unlink;
  folder.fs.unlink = (name) => {
    if (name === locked) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    unlink(name);
  };
  const r = pruneBackups({ fs: folder.fs, database: 'cassidys', nowMs: now });
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /EBUSY/);
  assert.ok(!folder.files.has(dumpAt(41 * DAY).name));
  assert.ok(folder.files.has(locked));
});

// A8-04: the clock jumped 40 days ahead on a hub that had been backing up every 5 minutes.
// Every real dump now looks 40 days old; before, all but the one just taken were deleted,
// the pre-upgrade dump with them.
test('a forward clock jump holds pruning instead of deleting every real backup', () => {
  const real = Date.parse('2026-11-19T12:00:00Z');
  const at = (ms, prefix = '') => ({
    name: `${prefix}cassidys_${stamp(ms)}.dump`,
    mtimeMs: ms,
  });
  const entries = [];
  for (let m = 0; m < 30 * 24 * 60; m += 5) entries.push(at(real - m * MIN));
  entries.push(at(real - 3 * DAY, 'pre-upgrade-'));
  const jumped = real + 40 * DAY;
  entries.push(at(jumped));
  const plan = planRetention(entries, 'cassidys', jumped);
  assert.equal(plan.delete.length, 0);
  assert.match(plan.held, /clock/);
  assert.match(plan.held, /960 hours/);
  // Still held a day later (288 more dumps), so someone has time to see it.
  for (let m = 5; m <= 24 * 60; m += 5) entries.push(at(jumped + m * MIN));
  assert.equal(planRetention(entries, 'cassidys', jumped + DAY).delete.length, 0);
  // After the keep-everything window (48 hours) the tiers apply again: a real stop of more
  // than a day is not held for ever.
  for (let m = 24 * 60 + 5; m <= 49 * 60; m += 5) entries.push(at(jumped + m * MIN));
  const later = planRetention(entries, 'cassidys', jumped + 49 * HOUR);
  assert.equal(later.held, undefined);
  assert.ok(later.delete.length > 0);
});

test('normal running every 5 minutes never holds, whatever the time of day', () => {
  const entries = [];
  for (let age = 0; age <= 10 * DAY; age += 5 * MIN) entries.push(dumpAt(age));
  for (let step = 0; step < 24; step++) {
    const nowMs = now + step * HOUR;
    const more = [];
    for (let m = 5; m <= step * 60; m += 5) {
      const ms = now + m * MIN;
      more.push({ name: `cassidys_${stamp(ms)}.dump`, mtimeMs: ms });
    }
    assert.equal(planRetention([...entries, ...more], 'cassidys', nowMs).held, undefined);
  }
});

test('a clock set far back (dumps dated over a day ahead) holds pruning too', () => {
  const entries = [dumpAt(-2 * DAY), dumpAt(0), dumpAt(40 * DAY)];
  const plan = planRetention(entries, 'cassidys', now);
  assert.equal(plan.delete.length, 0);
  assert.match(plan.held, /in the future.*clock/);
});

// A8-02: a dump cut off (full disk, power) leaves <name>.dump.partial behind.
test('stale .partial files of this database are removed, even while pruning is held', () => {
  const partial = (name, ageMs) => ({ name: `${name}.partial`, mtimeMs: now - ageMs });
  const old = partial(dumpAt(2 * HOUR).name, 2 * HOUR);
  const writing = partial(dumpAt(MIN).name, MIN);
  const other = partial(`other_${stamp(now - 2 * HOUR)}.dump`, 2 * HOUR);
  assert.deepEqual(stalePartials([old, writing, other, dumpAt(0)], 'cassidys', now), [old.name]);
  // Held (the newest regular dump is 25 hours old) and still the partial goes.
  const folder = fakeFolder([dumpAt(25 * HOUR), dumpAt(40 * DAY)]);
  folder.files.set(old.name, old.mtimeMs);
  folder.files.set(writing.name, writing.mtimeMs);
  const r = pruneBackups({ fs: folder.fs, database: 'cassidys', nowMs: now });
  assert.ok(r.held);
  assert.deepEqual(r.partials, [old.name]);
  assert.ok(!folder.files.has(old.name));
  assert.ok(folder.files.has(writing.name));
  // A dry run lists it and deletes nothing.
  folder.files.set(old.name, old.mtimeMs);
  const dry = pruneBackups({ fs: folder.fs, database: 'cassidys', nowMs: now, dryRun: true });
  assert.deepEqual(dry.partials, [old.name]);
  assert.ok(folder.files.has(old.name));
  // removeStalePartials alone (backup.mjs runs it before every dump).
  assert.deepEqual(removeStalePartials({ fs: folder.fs, database: 'cassidys', nowMs: now }), {
    removed: [old.name],
    failed: [],
  });
});

// Follow-up to A8-04: a hold only printed is a hold nobody sees, and 48 hours later the old
// backups go. Prune records it next to the backups for the hub monitor.
function folderWithText(entries) {
  const folder = fakeFolder(entries);
  const text = new Map();
  const writes = [];
  Object.assign(folder.fs, {
    readFile: (name) => {
      if (!text.has(name)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return text.get(name);
    },
    writeFile: (name, body) => {
      writes.push(name);
      text.set(name, body);
    },
    rename: (from, to) => {
      text.set(to, text.get(from));
      text.delete(from);
    },
  });
  const status = () => JSON.parse(text.get(HOLD_STATUS_FILE));
  return { ...folder, text, writes, status };
}

test('a clock hold is written for the monitor, keeps its start time, and clears when it ends', () => {
  const real = Date.parse('2026-11-19T12:00:00Z');
  const at = (ms) => ({ name: `cassidys_${stamp(ms)}.dump`, mtimeMs: ms });
  const entries = [];
  for (let m = 0; m < 3 * 24 * 60; m += 5) entries.push(at(real - m * MIN));
  const jumped = real + 40 * DAY;
  entries.push(at(jumped));
  const folder = folderWithText(entries);
  const held = pruneBackups({ fs: folder.fs, database: 'cassidys', nowMs: jumped });
  assert.ok(held.held);
  assert.equal(held.statusError, undefined);
  assert.deepEqual(folder.status(), {
    held: true,
    kind: 'clock',
    why: `backups jumped 960 hours; old backups are deleted from ${new Date(jumped + 48 * HOUR).toISOString()}`,
    since: new Date(jumped).toISOString(),
    checkedAt: new Date(jumped).toISOString(),
  });
  // Written to a temporary name first, then renamed: a reader never sees half a file.
  assert.deepEqual(folder.writes, [`${HOLD_STATUS_FILE}.tmp`]);
  assert.ok(!folder.text.has(`${HOLD_STATUS_FILE}.tmp`));
  // An hour on, still held: the start stays the first run's.
  for (let m = 5; m <= 60; m += 5) folder.files.set(at(jumped + m * MIN).name, jumped + m * MIN);
  pruneBackups({ fs: folder.fs, database: 'cassidys', nowMs: jumped + HOUR });
  assert.equal(folder.status().since, new Date(jumped).toISOString());
  assert.equal(folder.status().checkedAt, new Date(jumped + HOUR).toISOString());
  // After the 48 hours the tiers apply again, and the file says so.
  for (let m = 65; m <= 49 * 60; m += 5)
    folder.files.set(at(jumped + m * MIN).name, jumped + m * MIN);
  const later = pruneBackups({ fs: folder.fs, database: 'cassidys', nowMs: jumped + 49 * HOUR });
  assert.equal(later.held, undefined);
  assert.deepEqual(folder.status(), {
    held: false,
    checkedAt: new Date(jumped + 49 * HOUR).toISOString(),
  });
});

test('a dry run writes no hold status, and a status that cannot be written does not stop clean-up', () => {
  const folder = folderWithText([dumpAt(0), dumpAt(40 * DAY)]);
  pruneBackups({ fs: folder.fs, database: 'cassidys', nowMs: now, dryRun: true });
  assert.equal(folder.writes.length, 0);
  folder.fs.writeFile = () => {
    throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
  };
  const r = pruneBackups({ fs: folder.fs, database: 'cassidys', nowMs: now });
  assert.match(r.statusError, /EACCES/);
  assert.ok(!folder.files.has(dumpAt(40 * DAY).name));
  // A damaged status file is replaced, not trusted.
  const damaged = folderWithText([dumpAt(-2 * DAY), dumpAt(0)]);
  damaged.text.set(HOLD_STATUS_FILE, '{"held":tr');
  pruneBackups({ fs: damaged.fs, database: 'cassidys', nowMs: now });
  assert.equal(damaged.status().kind, 'clock');
  assert.equal(damaged.status().since, new Date(now).toISOString());
});
