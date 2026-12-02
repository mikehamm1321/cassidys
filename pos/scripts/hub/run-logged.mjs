#!/usr/bin/env node
// Runs one program and writes its output (stdout and stderr) to a log that rotates at 20 MB,
// keeping 10 older files, while the program runs (logs.mjs says why it must be this program
// that writes the log on Windows). Exits with the program's exit code. run-service.ps1 starts
// the hub and the print service through this.
//   node scripts/hub/run-logged.mjs --log <file> [--max-bytes N] [--keep N] -- <program> [args...]
import { spawn } from 'node:child_process';
import { LOG_LIMITS, RotatingLog } from './logs.mjs';

const argv = process.argv.slice(2);
const split = argv.indexOf('--');
const options = split === -1 ? argv : argv.slice(0, split);
const command = split === -1 ? [] : argv.slice(split + 1);
const option = (name) => {
  const i = options.indexOf(`--${name}`);
  return i === -1 ? undefined : options[i + 1];
};
const file = option('log');
const maxBytes = Number(option('max-bytes') ?? LOG_LIMITS.maxBytes);
const keep = Number(option('keep') ?? LOG_LIMITS.keep);
if (!file || command.length === 0 || !(maxBytes > 0) || !Number.isInteger(keep) || keep < 1) {
  console.error('run-logged: usage --log <file> [--max-bytes N] [--keep N] -- <program> [args...]');
  process.exit(2);
}

const log = new RotatingLog(file, { maxBytes, keep });
const write = (data) => {
  try {
    log.write(data);
  } catch {
    // A full disk must not stop the hub: the output is dropped (the disk alert covers it).
  }
};
const child = spawn(command[0], command.slice(1), {
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
child.stdout.on('data', write);
child.stderr.on('data', write);
child.on('error', (error) => {
  write(`run-logged: could not start ${command[0]}: ${error.message}\n`);
  log.close();
  process.exit(127);
});
child.on('close', (code) => {
  log.close();
  process.exit(code ?? 1);
});
