import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideRestore,
  describeDump,
  hubProbeTargets,
  nextSteps,
  restoreNames,
  safetyDumpName,
} from './restore-plan.mjs';

const DB = 'cassidys';
const base = {
  hub: true,
  nodeEnv: 'production',
  hubAnswering: false,
  hubAddress: 'localhost:443',
  confirmation: DB,
  database: DB,
  databaseExists: true,
  noSafetyDump: false,
  noAfterRestore: false,
};

test('every combination of flags, settings, hub state and confirmation', () => {
  let cases = 0;
  for (const hub of [true, false])
    for (const nodeEnv of ['production', 'development', undefined])
      for (const hubAnswering of [true, false, undefined])
        for (const confirmation of [undefined, '', 'cassidys_dev', 'CASSIDYS', DB, ` ${DB} `])
          for (const databaseExists of [true, false])
            for (const noSafetyDump of [true, false])
              for (const noAfterRestore of [true, false]) {
                cases++;
                const input = {
                  ...base,
                  hub,
                  nodeEnv,
                  hubAnswering,
                  confirmation,
                  databaseExists,
                  noSafetyDump,
                  noAfterRestore,
                };
                const d = decideRestore(input);
                const why = JSON.stringify(input);
                if (!hub) {
                  if (nodeEnv === 'production') {
                    assert.equal(d.ok, false, why);
                    assert.equal(d.code, 'production-needs-hub', why);
                  } else {
                    // The dev path is unchanged: no hub checks, no safety dump.
                    assert.equal(d.ok, true, why);
                    assert.equal(d.mode, 'dev', why);
                    assert.equal(d.safetyDump, false, why);
                  }
                  continue;
                }
                // Hub mode, production or not: every condition must hold.
                const typed = typeof confirmation === 'string' ? confirmation.trim() : undefined;
                const allowed = !noAfterRestore && hubAnswering === false && typed === DB;
                assert.equal(d.ok, allowed, why);
                if (!allowed) {
                  const expected = noAfterRestore
                    ? 'after-restore-required'
                    : hubAnswering !== false
                      ? 'hub-running'
                      : 'not-confirmed';
                  assert.equal(d.code, expected, why);
                  assert.ok(d.message.length > 0, why);
                  continue;
                }
                assert.equal(d.mode, 'hub', why);
                assert.equal(d.safetyDump, databaseExists && !noSafetyDump, why);
                // Whenever the current database is wiped without a copy, it says so.
                if (databaseExists && noSafetyDump)
                  assert.ok(
                    d.warnings.some((w) => /NO SAFETY DUMP/.test(w)),
                    why,
                  );
                if (!databaseExists)
                  assert.ok(
                    d.warnings.some((w) => /does not exist/.test(w)),
                    why,
                  );
                if (d.safetyDump) assert.deepEqual(d.warnings, [], why);
              }
  assert.equal(cases, 2 * 3 * 3 * 6 * 2 * 2 * 2);
});

test('without --hub on the hub, the refusal names the hub mode', () => {
  const d = decideRestore({ ...base, hub: false });
  assert.match(d.message, /NODE_ENV=production/);
  assert.match(d.message, /pnpm db:restore -- --hub --file <dump>/);
  assert.match(d.message, /disaster-recovery\.md/);
});

test('a running hub must be stopped first, and the message says how', () => {
  const d = decideRestore({ ...base, hubAnswering: true });
  assert.match(d.message, /answers on localhost:443/);
  assert.match(d.message, /scripts\\hub\\service\.ps1 -Stop/);
  assert.match(d.message, /nothing was changed/);
  // Not knowing is treated as running.
  assert.equal(decideRestore({ ...base, hubAnswering: undefined }).code, 'hub-running');
});

test('the database name must be typed exactly (spaces around it are forgiven)', () => {
  assert.match(decideRestore({ ...base, confirmation: undefined }).message, /--confirm cassidys/);
  assert.match(
    decideRestore({ ...base, confirmation: 'cassidys_dev' }).message,
    /typed "cassidys_dev" but the database is "cassidys": nothing was changed/,
  );
  assert.equal(decideRestore({ ...base, confirmation: ' cassidys\r\n' }).ok, true);
});

test('hub mode always runs the after-restore step', () => {
  assert.match(decideRestore({ ...base, noAfterRestore: true }).message, /after-restore/);
});

test('a safety dump is named pre-restore-, so retention keeps it 30 days', () => {
  assert.equal(
    safetyDumpName('cassidys', '2026-11-15_10-00-00Z'),
    'pre-restore-cassidys_2026-11-15_10-00-00Z.dump',
  );
});

test('the hub is looked for on HUB_URL and on PORT (both, when they differ)', () => {
  assert.deepEqual(
    hubProbeTargets({ HUB_URL: 'https://localhost', PORT: '443', HTTPS_PFX_FILE: 'x' }),
    [
      { host: 'localhost', port: 443, url: 'https://localhost/v1/health' },
      { host: '127.0.0.1', port: 443, url: 'https://127.0.0.1:443/v1/health' },
    ],
  );
  assert.deepEqual(hubProbeTargets({}), [
    { host: '127.0.0.1', port: 4000, url: 'http://127.0.0.1:4000/v1/health' },
  ]);
  assert.deepEqual(hubProbeTargets({ HUB_URL: 'http://127.0.0.1:4000/' }), [
    { host: '127.0.0.1', port: 4000, url: 'http://127.0.0.1:4000/v1/health' },
  ]);
});

test('says what is restored: file, when it was taken, size', () => {
  const now = Date.parse('2026-11-15T12:00:00Z');
  const lines = describeDump(
    {
      path: 'C:\\CassidysPOS\\backups\\cassidys_2026-11-15_11-55-00Z.dump',
      bytes: 210_000_000,
      mtimeMs: now,
    },
    now,
  );
  assert.match(lines.join('\n'), /cassidys_2026-11-15_11-55-00Z\.dump/);
  assert.match(lines.join('\n'), /taken 2026-11-15T11:55:00\.000Z \(5 minutes ago\)/);
  assert.match(lines.join('\n'), /200\.3 MB/);
  // A renamed file: the file date, said so.
  const renamed = describeDump({ path: 'x.dump', bytes: 2048, mtimeMs: now - 3 * 3_600_000 }, now);
  assert.match(
    renamed.join('\n'),
    /file date 2026-11-15T09:00:00\.000Z \(3 hours ago; the name has no time\)/,
  );
  assert.match(renamed.join('\n'), /2\.0 KB/);
});

test('the next steps: migrations already ran; start the hub, check health, the by-hand list', () => {
  // A8-01: restore.mjs migrates the restored copy before the after-restore step and the swap.
  const steps = nextSteps({ HUB_URL: 'https://localhost' }).join('\n');
  assert.match(steps, /already brought up to this release \(pnpm db:migrate ran\)/);
  assert.match(steps, /1\. .*scripts\\hub\\service\.ps1 -Start/);
  assert.match(steps, /2\. .*https:\/\/localhost\/v1\/health/);
  assert.match(steps, /3\. .*disaster-recovery\.md/);
  assert.doesNotMatch(steps, /^ {2}4\./m);
  assert.match(steps, /3\. .*section 4\b/); // the by-hand list is section 4
  const kept = nextSteps({}, 'cassidys_before_restore_20261119120000').join('\n');
  assert.match(kept, /4\. The replaced database is kept as cassidys_before_restore_20261119120000/);
});

test('restores beside the live database: a scratch name and a name to keep the old one under', () => {
  const at = new Date('2026-11-19T12:34:56.789Z');
  assert.deepEqual(restoreNames('cassidys', at), {
    scratch: 'cassidys_restoring',
    kept: 'cassidys_before_restore_20261119123456',
  });
  // PostgreSQL would cut a longer name short; quotes and spaces are refused before anything.
  assert.throws(() => restoreNames('a'.repeat(40), at), /too long.*nothing was changed/);
  assert.equal(restoreNames('a'.repeat(25), at).kept.length, 55);
  for (const bad of ['cas"sidys', "o'neil", 'two words', ''])
    assert.throws(() => restoreNames(bad, at), /nothing was changed/, bad);
});
