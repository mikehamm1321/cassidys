#!/usr/bin/env node
// M10-T04: is the newest backup fresh, and is it intact? Exit 1 when backups have stopped
// or the newest dump does not match its SHA-256 sidecar, so a scheduler or monitor can alert.
//   node --env-file-if-exists=.env scripts/backup/status.mjs [--url <postgres url>] [--out backups] [--max-age 10]
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { arg, parseDbUrl } from './lib.mjs';
import { backupStatus, MAX_AGE_MINUTES } from './policy.mjs';

const url = arg('url', process.env.DATABASE_URL);
if (!url || url === true) {
  console.error('status: pass --url or set DATABASE_URL');
  process.exit(78);
}
const dir = resolve(String(arg('out', 'backups')));
const maxAge = Number(arg('max-age', MAX_AGE_MINUTES));
const { database } = parseDbUrl(url);
const entries = existsSync(dir)
  ? readdirSync(dir).map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }))
  : [];
const status = backupStatus(entries, database, Date.now(), maxAge);
let intact = true;
if (status.file !== undefined) {
  const sidecar = join(dir, `${status.file}.sha256`);
  const expected = existsSync(sidecar) ? readFileSync(sidecar, 'utf8').split(/\s+/)[0] : '';
  const actual = createHash('sha256')
    .update(readFileSync(join(dir, status.file)))
    .digest('hex');
  intact = expected === actual;
}
console.log(`backup status: ${status.message}${intact ? '' : '; its checksum does NOT match'}`);
process.exitCode = status.ok && intact ? 0 : 1;
