/**
 * Support S0: the freeze watchdog's real Worker entry. A separate file served from the hub,
 * not a blob: URL, because the hub's page policy (apps/api/src/routes/apps.ts) allows workers
 * from 'self' only (blob: only on map pages). All logic is in freezeWorker.ts.
 */
import { runFreezeWorker, type WorkerScope } from './freezeWorker';

const scope = self as unknown as WorkerScope;

runFreezeWorker(scope, {
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => {
    clearInterval(id as ReturnType<typeof setInterval>);
  },
});
