// M10-T03c: the hub installer and the terminal trust script stay parseable, and the installer's
// default is a dry run that changes nothing (it never reaches a "DO:" step). Windows only.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const windows = process.platform === 'win32';
const ps = (args) =>
  spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
    encoding: 'utf8',
    timeout: 60_000,
  });

test('the hub scripts parse', { skip: !windows }, () => {
  for (const file of [
    'install.ps1',
    'trust-hub.ps1',
    'run-service.ps1',
    'release.ps1',
    'upgrade.ps1',
    'rollback.ps1',
  ]) {
    const r = ps([
      '-Command',
      `$e=$null; [System.Management.Automation.Language.Parser]::ParseFile('${here(file)}',[ref]$null,[ref]$e) | Out-Null; $e.Count`,
    ]);
    assert.equal(r.stdout.trim(), '0', `${file}: ${r.stdout}${r.stderr}`);
  }
});

test('the installer without -Apply only plans', { skip: !windows }, () => {
  const r = ps(['-File', here('install.ps1'), '-DataDir', 'C:\\CassidysHubDryRunTest']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dry run: nothing is changed/);
  assert.match(r.stdout, /PLAN: tasks CassidysPOS Hub and CassidysPOS Printing: at boot/);
  assert.match(r.stdout, /Dry run only: nothing was changed/);
  assert.doesNotMatch(r.stdout, /^DO:/m);
  // The folder it would create was not created.
  assert.equal(ps(['-Command', "Test-Path 'C:\\CassidysHubDryRunTest'"]).stdout.trim(), 'False');
});

// Review finding: cmd.exe stripped the quotes around node.exe under "Program Files", so the
// tasks never started. The wrapper's real command line runs Node once and logs its output.
test('the service wrapper starts Node and logs it', { skip: !windows }, async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'run-service-'));
  try {
    const log = join(dir, 'svc.log');
    const r = ps([
      '-File',
      here('run-service.ps1'),
      '-Folder',
      fileURLToPath(new URL('../../apps/api/', import.meta.url)),
      '-Script',
      '--version',
      '-Log',
      log,
      '-Once',
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(readFileSync(log, 'utf8'), /^v[0-9]+[.]/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
