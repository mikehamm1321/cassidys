import type { ClientErrorReport, SupportApp } from '@cassidys/contracts';
import { TICK_MS, initialFreezeState, stepFreeze, type FreezeEvent } from './freezeWatch';

/**
 * Support S0: the freeze watchdog's worker side. It runs on its own thread, so it can still
 * report while the page is stuck. It sends the FREEZE report itself with `fetch` to the hub,
 * using the device token the page gave it at start (kept in memory only, never stored).
 *
 * Kept free of Worker globals so tests drive it with a fake scope. `freeze.worker.ts` is the
 * real entry. It imports types only from the contracts package so the worker file stays small.
 */

/** Page -> worker. */
export type ToWorker =
  | {
      type: 'start';
      hubUrl: string;
      token: string | undefined;
      app: SupportApp;
      appVersion: string;
      screen: string | undefined;
      hidden: boolean;
    }
  | { type: 'token'; token: string | undefined }
  | { type: 'tick'; screen: string | undefined }
  | { type: 'hidden'; hidden: boolean }
  | { type: 'closing'; closing: boolean }
  | { type: 'stop' };

/** Worker -> page: a report the worker could not deliver, for the page's own queue. */
export interface FromWorker {
  type: 'unsent';
  report: ClientErrorReport;
}

export interface WorkerScope {
  postMessage(message: FromWorker): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  close?(): void;
}

export interface WorkerDeps {
  fetch: (url: string, init: RequestInit) => Promise<{ status: number }>;
  now: () => number;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (id: unknown) => void;
}

const REQUEST_TIMEOUT_MS = 10_000;

export function runFreezeWorker(scope: WorkerScope, deps: WorkerDeps): void {
  let state = initialFreezeState();
  let config: Extract<ToWorker, { type: 'start' }> | undefined;
  let timer: unknown;

  const deliver = async (report: ClientErrorReport, final: boolean): Promise<void> => {
    let ok = false;
    try {
      const token = config?.token;
      if (config !== undefined && token !== undefined && token !== '') {
        const init: RequestInit = {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-device-token': token },
          body: JSON.stringify({ reports: [report] }),
          cache: 'no-store',
        };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
          init.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const res = await deps.fetch(`${config.hubUrl}/v1/client-errors`, init);
        ok = res.status >= 200 && res.status < 300;
      }
    } catch {
      ok = false;
    }
    // The START report may be lost; the END one carries the whole length, so the page keeps it.
    if (!ok && final) {
      try {
        scope.postMessage({ type: 'unsent', report });
      } catch {
        // Nothing more to do: the watchdog must never be a problem itself.
      }
    }
  };

  const feed = (event: FreezeEvent) => {
    const result = stepFreeze(state, event);
    state = result.state;
    const action = result.action;
    if (action === undefined || config === undefined) return;
    const report: ClientErrorReport = {
      app: config.app,
      appVersion: config.appVersion,
      kind: 'FREEZE',
      message: '',
      occurredAt: new Date(action.since).toISOString(),
      frozenMs: action.frozenMs,
      count: 1,
    };
    if (config.screen !== undefined) report.screen = config.screen;
    void deliver(report, action.phase === 'end');
  };

  const stop = () => {
    if (timer !== undefined) deps.clearInterval(timer);
    timer = undefined;
    config = undefined;
    state = initialFreezeState();
  };

  scope.addEventListener('message', (event) => {
    try {
      const msg = event.data as ToWorker | null;
      if (msg === null || typeof msg !== 'object') return;
      const at = deps.now();
      switch (msg.type) {
        case 'start':
          stop();
          config = msg;
          state = { ...initialFreezeState(), hidden: msg.hidden, lastCheck: at };
          feed({ type: 'tick', at });
          timer = deps.setInterval(() => {
            try {
              feed({ type: 'check', at: deps.now() });
            } catch {
              // never let the watchdog throw
            }
          }, TICK_MS);
          break;
        case 'token':
          if (config !== undefined) config = { ...config, token: msg.token };
          break;
        case 'tick':
          if (config !== undefined) config = { ...config, screen: msg.screen };
          feed({ type: 'tick', at });
          break;
        case 'hidden':
          feed({ type: 'hidden', at, hidden: msg.hidden });
          break;
        case 'closing':
          feed({ type: 'closing', at, closing: msg.closing });
          break;
        case 'stop':
          stop();
          break;
      }
    } catch {
      // never let the watchdog throw
    }
  });
}
