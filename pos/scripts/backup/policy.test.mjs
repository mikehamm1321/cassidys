import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backupStatus,
  backupTimeFromName,
  drillVerdict,
  newestBackup,
  parseKeep,
  readKey,
  seal,
  unseal,
} from './policy.mjs';

const min = 60_000;
const now = Date.parse('2026-11-09T20:00:00Z');
const entry = (name, ageMinutes) => ({ name, mtimeMs: now - ageMinutes * min });

test('picks the newest dump of the right database', () => {
  const entries = [
    entry('cassidys_a.dump', 12),
    entry('cassidys_b.dump', 3),
    entry('cassidys_a.dump.sha256', 12),
    entry('cassidys_b.dump.sha256', 1),
    entry('other_c.dump', 0),
  ];
  assert.equal(newestBackup(entries, 'cassidys').name, 'cassidys_b.dump');
});

test('says backups have stopped when the newest is too old, or there is none', () => {
  const done = (name, age) => [entry(name, age), entry(`${name}.sha256`, age)];
  assert.equal(backupStatus(done('cassidys_x.dump', 4), 'cassidys', now).ok, true);
  const stale = backupStatus(done('cassidys_x.dump', 11), 'cassidys', now);
  assert.equal(stale.ok, false);
  assert.match(stale.message, /11 min old .*backups have stopped/);
  assert.equal(backupStatus([], 'cassidys', now).ok, false);
  assert.equal(backupStatus(done('cassidys_x.dump', 25), 'cassidys', now, 30).ok, true);
});

test('says the clock moved when the newest backup is over 5 minutes in the future (A8-10)', () => {
  const done = (name, age) => [entry(name, age), entry(`${name}.sha256`, age)];
  const moved = backupStatus(done('cassidys_x.dump', -90), 'cassidys', now);
  assert.equal(moved.ok, false);
  assert.match(moved.message, /90 min in the future: the clock moved/);
  assert.doesNotMatch(moved.message, /-90/);
  assert.equal(backupStatus(done('cassidys_x.dump', -4), 'cassidys', now).ok, true);
});

test('seals a backup so only the key opens it, and any change is caught', () => {
  const key = Buffer.alloc(32, 7);
  const plain = Buffer.from('PGDMP pretend dump bytes');
  const sealed = seal(plain, key);
  assert.ok(!sealed.includes(plain));
  assert.deepEqual(unseal(sealed, key), plain);
  assert.throws(() => unseal(sealed, Buffer.alloc(32, 8)));
  const tampered = Buffer.from(sealed);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => unseal(tampered, key));
  assert.throws(() => unseal(plain, key), /Not a sealed backup/);
});

test('passes a drill only when the data checks out within the RTO', () => {
  assert.equal(drillVerdict({ elapsedMs: 4 * min, checksOk: true }).pass, true);
  assert.equal(drillVerdict({ elapsedMs: 16 * min, checksOk: true }).pass, false);
  assert.equal(drillVerdict({ elapsedMs: 1 * min, checksOk: false }).pass, false);
  assert.match(drillVerdict({ elapsedMs: 90_000, checksOk: true }).message, /^PASS: .* 1\.5 min/);
});

test('never picks a dump still being written (no checksum sidecar yet)', () => {
  const entries = [
    entry('cassidys_old.dump', 6),
    entry('cassidys_old.dump.sha256', 6),
    entry('cassidys_new.dump', 0), // no sidecar: not finished, so not picked
    entry('cassidys_newer.dump.partial', 0),
  ];
  assert.equal(newestBackup(entries, 'cassidys').name, 'cassidys_old.dump');
});

test('a --keep count must be a whole number of at least 1', () => {
  assert.equal(parseKeep(undefined, 288), 288);
  assert.equal(parseKeep('30', 288), 30);
  for (const bad of ['30d', '0', '-1', '2.5', ''])
    assert.throws(() => parseKeep(bad, 288), /whole number/);
});

test('refuses short or crafted sealed files, and seals each copy with a fresh IV', () => {
  const key = Buffer.alloc(32, 7);
  assert.throws(() => unseal(Buffer.from('CPB1'), key), /Not a sealed backup/);
  assert.throws(() => unseal(Buffer.concat([Buffer.from('CPB1'), Buffer.alloc(20)]), key));
  const a = seal(Buffer.from('same'), key);
  const b = seal(Buffer.from('same'), key);
  assert.notDeepEqual(a.subarray(4, 16), b.subarray(4, 16));
});

test('reads when a dump started from its name', () => {
  assert.equal(
    backupTimeFromName('backups/cassidys_2026-11-10_02-56-00Z.dump')?.toISOString(),
    '2026-11-10T02:56:00.000Z',
  );
  for (const bad of [
    'cassidys.dump',
    'cassidys_2026-11-10_02-56-00Z.dump.sealed',
    'x_2026-13-40_99-00-00Z.dump',
  ])
    assert.equal(backupTimeFromName(bad), undefined);
});

test('a key file must hold exactly 64 hex characters', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cpkey-'));
  const write = (text) => {
    const f = join(dir, `k${String(Math.random()).slice(2)}`);
    writeFileSync(f, text);
    return f;
  };
  assert.equal(readKey(write(`${'ab'.repeat(32)}\n`)).length, 32);
  for (const bad of ['ab'.repeat(31), 'zz'.repeat(32), '', 'ab'.repeat(33)])
    assert.throws(() => readKey(write(bad)), /64 hex/);
  rmSync(dir, { recursive: true, force: true });
});
