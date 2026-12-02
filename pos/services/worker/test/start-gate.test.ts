import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WORKER_TOPICS, startRefusal } from '../src/start-gate';

/**
 * R-81: the job runner in this service has no job of its own yet. Started, it claimed every
 * waiting job on the hub (timed kitchen sends among them), failed each one ten times and
 * left it dead. Nothing starts it (the installer runs only `monitor`); now nothing can.
 */
const here = fileURLToPath(new URL('..', import.meta.url));

describe('the worker service cannot be started while it handles no jobs (R-81)', () => {
  it('has no start script to run by mistake', () => {
    const pkg = JSON.parse(readFileSync(`${here}package.json`, 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['start']).toBeUndefined();
    expect(pkg.scripts['dev']).toBeUndefined();
    // The two entries the hub does use are still there.
    expect(pkg.scripts['monitor']).toContain('monitor-main.ts');
    expect(pkg.scripts['diagnose']).toContain('diagnose/main.ts');
  });

  it('refuses while no topic is its own, and would start once one is', () => {
    expect(WORKER_TOPICS).toEqual([]);
    expect(startRefusal([])).toMatch(/handles no jobs yet/);
    expect(startRefusal(['cloud.sync'])).toBeUndefined();
  });

  it('run directly, it stops at once with the reason and never opens the database', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      cwd: here,
      encoding: 'utf8',
      timeout: 20_000,
      // A database nobody listens on: a start that went ahead would hang on it or fail otherwise.
      env: { ...process.env, DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none' },
    });
    expect(run.status).toBe(78);
    expect(`${run.stdout}${run.stderr}`).toMatch(/handles no jobs yet/);
    expect(`${run.stdout}${run.stderr}`).not.toMatch(/polling outbox/);
  });
});
