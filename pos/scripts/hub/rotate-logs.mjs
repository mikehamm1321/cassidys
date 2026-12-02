#!/usr/bin/env node
// The hourly log step on the hub (task "CassidysPOS Logs", scripts/backup/install-schedule.ps1):
// rotate text logs over 20 MB (10 older files kept) and keep the last 5,000 lines of each
// .jsonl log. hub.log and printing.log are not listed: run-logged.mjs rotates them as it
// writes them. A busy file is left for the next hour. logs.mjs explains why this is safe.
//   node scripts/hub/rotate-logs.mjs [--rotate <file>]... [--trim <file>]...
import { LOG_LIMITS, rotateFile, trimFile } from './logs.mjs';

const argv = process.argv.slice(2);
const listed = (flag) => argv.flatMap((a, i) => (a === flag && argv[i + 1] ? [argv[i + 1]] : []));
const rotate = listed('--rotate');
const trim = listed('--trim');
if (rotate.length + trim.length === 0) {
  console.error('rotate-logs: usage [--rotate <file>]... [--trim <file.jsonl>]...');
  process.exit(2);
}
let busy = 0;
for (const file of rotate) {
  const r = rotateFile(file, LOG_LIMITS);
  if (r === 'busy') busy++;
  console.log(`rotate-logs: ${file}: ${r}`);
}
for (const file of trim) {
  const r = trimFile(file, { maxLines: LOG_LIMITS.jsonlLines });
  if (r.result === 'busy') busy++;
  console.log(
    `rotate-logs: ${file}: ${r.result}${r.removed ? ` (${String(r.removed)} old lines removed)` : ''}`,
  );
}
// Busy is normal now and then (tried again next hour); it is not a failure of the task.
process.exitCode = 0;
if (busy > 0) console.log(`rotate-logs: ${String(busy)} file(s) busy, left for the next run`);
