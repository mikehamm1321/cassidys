/**
 * The two ways the POS worker answers what it answers at all (see `routing.ts`), written
 * against injected functions so the tests drive them with fakes and fake timers.
 */

/** How long opening the page waits for the hub before the saved page is used. */
export const NETWORK_FIRST_TIMEOUT_MS = 3_000;

export interface Timer {
  set: (run: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

/** The hub answered, but with a failure of its own: the saved copy is better, if there is one. */
const failed = (response: { status: number }) => response.status >= 500;

/**
 * The hub's answer when it gives one within `timeoutMs`; the saved copy when the network
 * fails, the time runs out or the hub answers 5xx. With no saved copy: the hub's answer
 * whenever it comes (a late answer beats none), else the network's own failure, exactly as
 * without a worker. A 4xx is the hub's real answer and is passed on.
 */
export function networkFirst<R extends { status: number }>(options: {
  network: () => Promise<R>;
  saved: () => Promise<R | undefined>;
  timeoutMs: number;
  timer: Timer;
}): Promise<R> {
  const { network, saved, timeoutMs, timer } = options;
  const fromNetwork = network();
  // Watched below in every branch; this keeps a late failure from being "unhandled".
  fromNetwork.catch(() => undefined);

  return new Promise<R>((resolve, reject) => {
    let settled = false;
    const finish = (value: R) => {
      if (settled) return;
      settled = true;
      timer.clear(handle);
      resolve(value);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      timer.clear(handle);
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    /** The network let us down (`answer` is its 5xx, if it gave one): try the saved copy. */
    const fallBack = (answer: R | undefined, error: unknown) => {
      saved().then(
        (copy) => {
          if (copy !== undefined) finish(copy);
          else if (answer !== undefined) finish(answer);
          else fail(error);
        },
        () => {
          if (answer !== undefined) finish(answer);
          else fail(error);
        },
      );
    };
    const handle = timer.set(() => {
      if (settled) return;
      saved().then(
        (copy) => {
          // No saved copy: keep waiting for the network, whatever it says.
          if (copy !== undefined) finish(copy);
        },
        () => undefined,
      );
    }, timeoutMs);
    fromNetwork.then(
      (response) => {
        if (settled) return;
        if (failed(response)) fallBack(response, undefined);
        else finish(response);
      },
      (error: unknown) => {
        if (settled) return;
        fallBack(undefined, error);
      },
    );
  });
}

/** The saved copy when there is one (hashed files never change), else the network. */
export async function cacheFirst<R>(options: {
  saved: () => Promise<R | undefined>;
  network: () => Promise<R>;
}): Promise<R> {
  let copy: R | undefined;
  try {
    copy = await options.saved();
  } catch {
    copy = undefined;
  }
  return copy ?? options.network();
}
