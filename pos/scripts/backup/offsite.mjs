#!/usr/bin/env node
// M10-T04 nightly off-site copy: seal the newest finished backup (AES-256-GCM, authenticated)
// into a folder that leaves the shop (a synced cloud folder or a drive; the owner chooses,
// Q-19), and keep the newest N sealed copies there. Only sealed copies ever go off-site, and
// only a dump that matches its checksum is sealed.
//   node --env-file-if-exists=.env scripts/backup/offsite.mjs --to <folder> --key <key file> [--url <postgres url>] [--out backups] [--keep 30]
import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { arg, parseDbUrl } from './lib.mjs';
import { newestBackup, parseKeep, readKey, seal } from './policy.mjs';

const url = arg('url', process.env.DATABASE_URL);
const to = arg('to', undefined);
const keyFile = arg('key', process.env.BACKUP_KEY_FILE);
if (!url || url === true || typeof to !== 'string' || typeof keyFile !== 'string') {
  console.error('offsite: pass --to <folder> and --key <file> (and --url or DATABASE_URL)');
  process.exit(78);
}
const dir = resolve(String(arg('out', 'backups')));
const keepArg = arg('keep', undefined);
const keep = parseKeep(typeof keepArg === 'string' ? keepArg : undefined, 30);
const { database } = parseDbUrl(url);
const entries = existsSync(dir)
  ? readdirSync(dir).map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }))
  : [];
const newest = newestBackup(entries, database);
if (newest === undefined) throw new Error(`offsite: no finished backup of ${database} in ${dir}`);
const plain = readFileSync(join(dir, newest.name));
const expected = readFileSync(join(dir, `${newest.name}.sha256`), 'utf8').split(/\s+/)[0];
if (createHash('sha256').update(plain).digest('hex') !== expected)
  throw new Error(`offsite: ${newest.name} does not match its checksum; not copied`);

const dest = resolve(to);
const out = join(dest, `${newest.name}.sealed`);
const temp = `${out}.writing`;
writeFileSync(temp, seal(plain, readKey(keyFile)));
renameSync(temp, out); // a crash never leaves a cut-off copy counted as kept

const sealed = readdirSync(dest)
  .filter((f) => f.startsWith(`${database}_`) && f.endsWith('.dump.sealed'))
  .sort()
  .reverse();
for (const old of sealed.slice(keep)) unlinkSync(join(dest, old));
console.log(
  `offsite: ${newest.name} sealed to ${out}; kept ${String(Math.min(sealed.length, keep))}`,
);
