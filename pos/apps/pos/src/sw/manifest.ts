/**
 * What the build writes into the POS service worker (the plugin in `vite.config.ts`, which
 * keeps its own copy of these two names because its project cannot import from `src`; a test
 * checks the copies agree).
 */
export interface WorkerManifest {
  /** Names this build: a hash of every saved file's name and content. */
  buildId: string;
  /** The app's base path, e.g. `/pos/`. */
  base: string;
  /** Paths to save at install, e.g. `/pos/index.html`. Sorted. */
  files: string[];
}

/** The worker's file name, at the app root, so its scope is the whole app with no extra header. */
export const WORKER_FILE = 'sw.js';

/** The name in `worker.ts` that the build replaces with the manifest. */
export const MANIFEST_PLACEHOLDER = '__CASSIDYS_SW_MANIFEST__';
