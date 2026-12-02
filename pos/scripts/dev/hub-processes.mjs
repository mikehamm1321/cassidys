#!/usr/bin/env node
// Inventory workspace dev hubs; --stop explicitly stops only the listed workspace processes.
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export function isWorkspaceHub(process, root) {
  const command = (process.CommandLine ?? '').replaceAll('/', '\\').toLowerCase();
  const workspace = root.replaceAll('/', '\\').toLowerCase().replace(/\\$/, '');
  return (
    process.Name?.toLowerCase() === 'node.exe' &&
    command.includes(`${workspace}\\`) &&
    /(?:^|[\s"\\])src\\server\.ts(?:[\s"]|$)/.test(command)
  );
}

function run() {
  if (process.platform !== 'win32') throw new Error('This helper inventories Windows dev hubs.');
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--stop'))
    throw new Error('usage: node scripts/dev/hub-processes.mjs [--stop]');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const powershell = (command) =>
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      encoding: 'utf8',
      windowsHide: true,
    });
  const inventory = () => {
    const text = powershell(
      'Get-CimInstance Win32_Process -Filter "Name = \'node.exe\'" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress',
    ).trim();
    const value = text ? JSON.parse(text) : [];
    return (Array.isArray(value) ? value : [value]).filter((p) => isWorkspaceHub(p, root));
  };
  const found = inventory();
  if (!found.length) {
    console.log('No workspace hub processes.');
    return;
  }
  for (const p of found) console.log(`${p.ProcessId}: ${p.CommandLine}`);
  if (!args.includes('--stop')) return;
  // Check identity again before stopping; refuse a reused PID or changed command.
  const current = inventory();
  const ids = found
    .filter((p) =>
      current.some((q) => q.ProcessId === p.ProcessId && q.CommandLine === p.CommandLine),
    )
    .map((p) => p.ProcessId);
  if (ids.length !== found.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
    throw new Error('Hub process list changed; inspect again.');
  powershell(`Stop-Process -Id ${ids.join(',')}`);
  console.log(`Stopped ${ids.length} workspace hub processes.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    run();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
