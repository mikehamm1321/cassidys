#!/usr/bin/env node
// M10-T04: encrypt a backup for the off-site copy (AES-256-GCM, authenticated), or open
// one again. The key lives in a file on the hub, never next to the copies and never in git.
//   node scripts/backup/seal.mjs --new-key <key file>                         write a fresh key (never overwrites)
//   node scripts/backup/seal.mjs --key <key file> --file x.dump               -> x.dump.sealed
//   node scripts/backup/seal.mjs --key <key file> --open x.dump.sealed --out <folder>
// Opening needs an explicit --out that holds no sealed copies, so a plain dump is never
// written into a synced off-site folder.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { arg } from './lib.mjs';
import { newKeyHex, readKey, seal, unseal } from './policy.mjs';

const newKey = arg('new-key', undefined);
if (typeof newKey === 'string') {
  // 'wx' fails if the file exists: a key is never overwritten. Restrict it to SYSTEM and
  // Administrators on the hub (install-schedule.ps1 does).
  writeFileSync(newKey, `${newKeyHex()}\n`, { flag: 'wx', mode: 0o600 });
  console.log(
    `seal: new key written to ${newKey}. Keep a copy somewhere safe, apart from the backups.`,
  );
  process.exit(0);
}
const keyFile = arg('key', process.env.BACKUP_KEY_FILE);
if (typeof keyFile !== 'string') throw new Error('pass --key <file> or set BACKUP_KEY_FILE');
const key = readKey(keyFile);
const file = arg('file', undefined);
const open = arg('open', undefined);
if (typeof file === 'string') {
  const out = `${file}.sealed`;
  writeFileSync(out, seal(readFileSync(file), key));
  console.log(`seal: ${file} -> ${out}`);
} else if (typeof open === 'string') {
  const outDir = arg('out', undefined);
  if (typeof outDir !== 'string') throw new Error('pass --out <folder> for the opened dump');
  const dest = resolve(outDir);
  if (readdirSync(dest).some((f) => f.endsWith('.sealed')))
    throw new Error(`${dest} holds sealed copies: open into a different folder`);
  const out = join(dest, basename(open).replace(/\.sealed$/, ''));
  if (out.endsWith('.sealed') || existsSync(out)) throw new Error(`refusing to write ${out}`);
  writeFileSync(out, unseal(readFileSync(open), key), { flag: 'wx' });
  console.log(`seal: opened ${open} -> ${out}`);
} else {
  throw new Error('pass --file <dump> to seal or --open <dump.sealed> --out <folder> to open');
}
