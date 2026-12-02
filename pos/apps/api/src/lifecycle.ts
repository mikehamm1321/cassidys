/**
 * Starting and stopping the hub process (wave 24 review). Pure decisions and injected
 * seams, so `server.ts` stays a thin shell and these can be tested without a process.
 */

export type MigrationDecision =
  { action: 'ok' } | { action: 'warn'; message: string } | { action: 'refuse'; message: string };

export const MIGRATE_COMMAND = 'pnpm db:migrate';

/**
 * A schema behind the code fails per request (a missing table is a 500). A production hub
 * refuses to serve on it; a development one says so and carries on.
 */
export function migrationDecision(
  nodeEnv: 'development' | 'test' | 'production',
  pending: readonly string[],
): MigrationDecision {
  if (pending.length === 0) return { action: 'ok' };
  const names = pending.join(', ');
  const count = `${String(pending.length)} database migration(s) pending (${names})`;
  if (nodeEnv === 'production')
    return {
      action: 'refuse',
      message: `Refusing to start: ${count}. Run ${MIGRATE_COMMAND} in the hub folder, then start the hub again.`,
    };
  return { action: 'warn', message: `${count}: run ${MIGRATE_COMMAND}` };
}

export interface LifecycleLog {
  info(msg: string): void;
  error(obj: object, msg: string): void;
}

/** Longest a graceful close may take before the process exits anyway. */
export const CLOSE_LIMIT_MS = 20_000;

/**
 * Close the app and exit: 0 when the close finished, 1 when it failed or took longer than
 * `limitMs` (a stuck connection must not keep an upgrade waiting forever). Exits once.
 */
export function closeAndExit(options: {
  close: () => Promise<void>;
  exit: (code: number) => void;
  log: LifecycleLog;
  limitMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}): Promise<void> {
  const limitMs = options.limitMs ?? CLOSE_LIMIT_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    options.clearTimer ??
    ((handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });
  let done = false;
  const finish = (code: number) => {
    if (done) return;
    done = true;
    clearTimer(timer);
    options.exit(code);
  };
  const timer = setTimer(() => {
    if (done) return;
    options.log.error(
      { limitSeconds: limitMs / 1000 },
      `graceful stop did not finish within ${String(limitMs / 1000)} s; exiting`,
    );
    finish(1);
  }, limitMs);
  return (async () => {
    try {
      await options.close();
      finish(0);
    } catch (err) {
      options.log.error({ err }, 'error during shutdown');
      finish(1);
    }
  })();
}

/**
 * Watch for the upgrade script's stop file: checked every `everyMs`; when it exists it is
 * deleted, one line is logged and `onStop` runs (once). Returns a function that stops
 * watching. A stop file already there at start is left over from an earlier stop that never
 * reached this process: it is removed first, so it cannot stop the hub that just started.
 */
export function watchStopFile(options: {
  path: string;
  exists: (path: string) => boolean;
  remove: (path: string) => void;
  onStop: () => void;
  log: LifecycleLog;
  everyMs?: number;
  every?: (fn: () => void, ms: number) => () => void;
}): () => void {
  const every =
    options.every ??
    ((fn, ms) => {
      const handle = setInterval(fn, ms);
      handle.unref();
      return () => {
        clearInterval(handle);
      };
    });
  const removeQuietly = () => {
    try {
      options.remove(options.path);
    } catch (err) {
      options.log.error({ err }, 'could not delete the stop file');
    }
  };
  const there = () => {
    try {
      return options.exists(options.path);
    } catch {
      return false;
    }
  };
  if (there()) {
    removeQuietly();
    options.log.info('removed a stop file left from an earlier stop');
  }
  let stopped = false;
  const cancel = every(() => {
    if (stopped || !there()) return;
    stopped = true;
    cancel();
    removeQuietly();
    options.log.info('stop file found: finishing current work and stopping');
    options.onStop();
  }, options.everyMs ?? 1000);
  return () => {
    stopped = true;
    cancel();
  };
}
