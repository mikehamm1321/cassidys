// M10-T03c: the hub installer and the terminal trust script stay parseable, and the installer's
// default is a dry run that changes nothing (it never reaches a "DO:" step). Windows only,
// except the reading of the settings it writes, which runs anywhere.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
    'service.ps1',
    '../backup/install-schedule.ps1',
  ]) {
    const r = ps([
      '-Command',
      `$e=$null; [System.Management.Automation.Language.Parser]::ParseFile('${here(file)}',[ref]$null,[ref]$e) | Out-Null; $e.Count`,
    ]);
    assert.equal(r.stdout.trim(), '0', `${file}: ${r.stdout}${r.stderr}`);
  }
});

// The settings the installer writes to .env, read from its text (runs on any PC): the
// `$settings = [ordered]@{ ... }` block, one `KEY = value` line each, comments skipped.
function installerSettings() {
  const text = readFileSync(here('install.ps1'), 'utf8');
  const block = /^\$settings = \[ordered\]@\{\r?\n([\s\S]*?)^\}/m.exec(text);
  assert.ok(block, 'install.ps1 has no $settings = [ordered]@{ ... } block');
  const settings = new Map();
  for (const line of block[1].split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const m = /^\s+([A-Z][A-Z0-9_]*) = (.+)$/.exec(line);
    assert.ok(m, `not a setting line: ${line}`);
    settings.set(m[1], m[2].trim());
  }
  return { text, settings };
}

// Support S0: pnpm hub:diagnose reads HUB_DATA_DIR (services/worker/src/diagnose/main.ts). An
// install with another -DataDir must tell it, or it would look in C:\CassidysHub.
test('the installer writes HUB_DATA_DIR from -DataDir into .env', () => {
  const { text, settings } = installerSettings();
  assert.ok(settings.has('PG_BIN') && settings.has('APPS_ROOT'), [...settings.keys()].join(' '));
  assert.equal(settings.get('HUB_DATA_DIR'), '$DataDir');
  // -DataDir is a parameter, defaulting to the folder hub:diagnose assumes in production.
  assert.match(text, /^\s*\[string\]\$DataDir = 'C:\\CassidysHub',$/m);
  const diagnose = readFileSync(here('../../services/worker/src/diagnose/main.ts'), 'utf8');
  assert.match(diagnose, /env\['HUB_DATA_DIR'\]/);
  assert.match(diagnose, /'C:\\\\CassidysHub'/);
  // Every key in $settings is written to .env, so HUB_DATA_DIR is too.
  assert.match(
    text,
    /foreach \(\$k in \$settings\.Keys\) \{ Set-EnvValue \$k \$settings\[\$k\] \}/,
  );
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

// Graceful stop: the program is told where its stop file is (HUB_STOP_FILE, next to its log),
// and a stop file left from before is cleared, so it cannot stop the new program at once.
test(
  'the service wrapper gives the program its stop file and clears an old one',
  { skip: !windows },
  async () => {
    const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } =
      await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'run-service-stop-'));
    try {
      const log = join(dir, 'hub.log');
      const stop = join(dir, 'hub.stop');
      writeFileSync(stop, '');
      writeFileSync(join(dir, 'hub.hold'), '');
      const program = join(dir, 'show-stop-file.mjs');
      writeFileSync(
        program,
        "import { existsSync } from 'node:fs';\nconst f = process.env.HUB_STOP_FILE;\nconsole.log(`stop file: ${f} exists: ${String(existsSync(f))}`);\n",
      );
      const r = ps([
        '-File',
        here('run-service.ps1'),
        '-Folder',
        fileURLToPath(new URL('../../apps/api/', import.meta.url)),
        '-Script',
        program,
        '-Log',
        log,
        '-Once',
      ]);
      assert.equal(r.status, 0, r.stderr);
      // Node may also log that the repo has no .env; only the program's own line is compared.
      const lines = readFileSync(log, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.startsWith('stop file:'));
      assert.deepEqual(lines, [`stop file: ${stop} exists: false`]);
      assert.equal(existsSync(join(dir, 'hub.hold')), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// release.ps1's graceful stop on a stand-in program (matched by a pattern only it has, so no
// other program on this PC is waited for): it makes the stop file and the hold, and reports
// "graceful" when the program exits in time, "forced" when it does not. It never kills.
test('release.ps1 asks the hub to stop and waits for it', { skip: !windows }, async () => {
  const { spawn } = await import('node:child_process');
  const { existsSync, mkdirSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const data = mkdtempSync(join(tmpdir(), 'release-stop-'));
  mkdirSync(join(data, 'logs'));
  const stop = join(data, 'logs', 'hub.stop');
  const tag = `stand-in-hub-${String(process.pid)}-${String(Date.now())}`;
  // Polls for the stop file like the hub; `obey` decides whether it then exits.
  const standIn = (obey) =>
    spawn(
      process.execPath,
      [
        '-e',
        `const fs=require('fs');setInterval(()=>{if(fs.existsSync(process.argv[1])){fs.rmSync(process.argv[1]);if(${String(obey)})process.exit(0)}},200);setTimeout(()=>process.exit(9),60000)`,
        stop,
        tag,
      ],
      { stdio: 'ignore' },
    );
  const stopHub = () =>
    ps([
      '-Command',
      `. '${here('release.ps1')}'; Stop-HubGracefully -DataDir '${data}' -Seconds 5 -Match '${tag}'`,
    ]);
  try {
    const good = standIn(true);
    await new Promise((done) => setTimeout(done, 300));
    const r = stopHub();
    assert.match(r.stdout, /graceful/, r.stdout + r.stderr);
    assert.equal(good.exitCode ?? (await new Promise((done) => good.on('exit', done))), 0);
    assert.equal(existsSync(join(data, 'logs', 'hub.hold')), true);

    const stubborn = standIn(false);
    await new Promise((done) => setTimeout(done, 300));
    const f = stopHub();
    assert.match(f.stdout, /forced/, f.stdout + f.stderr);
    assert.equal(stubborn.exitCode, null); // still running: the caller force-kills
    stubborn.kill();
    assert.equal(existsSync(stop), false); // a stop file nobody took is cleared

    const none = stopHub();
    assert.match(none.stdout, /not running/, none.stdout + none.stderr);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

// A8-06, read from the script (it cannot run off Windows): a re-install backs the database up
// before it stops anything or migrates, and whatever fails after the schedules were paused,
// they are resumed (as upgrade.ps1 does), so backups and the monitor never stay off silently.
test('a re-install backs up first and always resumes the schedules it paused', async () => {
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(here('install.ps1'), 'utf8');
  const code = text
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  const at = (re) => {
    const m = re.exec(code);
    assert.ok(m, `missing ${String(re)}`);
    return m.index;
  };
  const backup = at(/scripts\\backup\\backup\.mjs --label pre-upgrade --if-exists/);
  const pause = at(/Stop-HubServices \$Repo -DataDir \$DataDir -PauseSchedules/);
  const install = at(/pnpm install --frozen-lockfile \}/);
  const migrate = at(/\{ pnpm db:migrate \}/);
  const tryAt = at(/\btry \{\s*\n\s*Step 'stop the hub/);
  const finallyAt = at(/\} finally \{\s*\n\s*if \(\$paused -and -not \$installed\)/);
  const done = at(/\$installed = \$true/);
  assert.ok(
    backup < pause && pause < install && install < migrate,
    'backup, stop, install, migrate',
  );
  assert.ok(tryAt < pause && migrate < done && done < finallyAt, 'the try covers every later step');
  // Everything up to the last step is inside the try: the schedules come back on any failure.
  assert.ok(at(/install-schedule\.ps1/) < done);
  assert.ok(at(/Start-ScheduledTask -TaskName 'CassidysPOS Printing'/) < done);
  const resume = code.slice(finallyAt, finallyAt + 1200);
  assert.match(resume, /Enable-ScheduledTask/);
  assert.match(resume, /\$PausedTasks/);
  assert.match(resume, /Start-ScheduledTask/);
  // The flag is set just before stopping: a stop that fails after pausing still resumes.
  const flag = at(/\$script:paused = \$true/);
  assert.ok(tryAt < flag && flag < pause);
});

test('install.ps1 stays Windows PowerShell 5.1 syntax', async () => {
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(here('install.ps1'), 'utf8')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  // PowerShell 7 only: null-coalescing, null-conditional, ternary, pipeline chains.
  for (const re of [/\?\?/, /\?\./, /\)\s*\?\s*\S[^\n]*\s:\s/, /\s(&&|\|\|)\s/])
    assert.doesNotMatch(code, re);
});
