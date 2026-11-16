import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NETWORK_FIRST_TIMEOUT_MS, cacheFirst, networkFirst } from '../../src/sw/strategies';

/** Backlog 3: how the POS worker answers what it answers, with fakes for the hub and caches. */
interface Res {
  status: number;
  from: string;
}
const hub = (status = 200): Res => ({ status, from: 'hub' });
const SAVED: Res = { status: 200, from: 'saved' };

const timer = {
  set: (run: () => void, ms: number): unknown => setTimeout(run, ms),
  clear: (handle: unknown) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/** A network call that settles when the test says. */
function pending() {
  let resolve: (r: Res) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<Res>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('network first (opening the POS page)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const run = (network: () => Promise<Res>, saved: () => Promise<Res | undefined>) =>
    networkFirst({ network, saved, timeoutMs: NETWORK_FIRST_TIMEOUT_MS, timer });

  it('waits 3 seconds for the hub', () => {
    expect(NETWORK_FIRST_TIMEOUT_MS).toBe(3_000);
  });

  it('a hub that answers serves its own page, and the saved one is not even read', async () => {
    const saved = vi.fn(() => Promise.resolve<Res | undefined>(SAVED));
    await expect(run(() => Promise.resolve(hub()), saved)).resolves.toEqual(hub());
    expect(saved).not.toHaveBeenCalled();
  });

  it('a hub that answers 2.9 s late still serves its page (the newest build)', async () => {
    const call = pending();
    const answer = run(
      () => call.promise,
      () => Promise.resolve(SAVED),
    );
    await vi.advanceTimersByTimeAsync(2_900);
    call.resolve(hub());
    await expect(answer).resolves.toEqual(hub());
  });

  it('a hub that is down: the saved page at once', async () => {
    await expect(
      run(
        () => Promise.reject(new TypeError('Failed to fetch')),
        () => Promise.resolve(SAVED),
      ),
    ).resolves.toEqual(SAVED);
  });

  it('a hub that does not answer: the saved page after 3 seconds, and a late answer changes nothing', async () => {
    const call = pending();
    let result: Res | undefined;
    void run(
      () => call.promise,
      () => Promise.resolve(SAVED),
    ).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual(SAVED);
    call.resolve(hub());
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toEqual(SAVED);
  });

  it('a hub failing with 5xx: the saved page; with none saved, the hub answer', async () => {
    await expect(
      run(
        () => Promise.resolve(hub(503)),
        () => Promise.resolve(SAVED),
      ),
    ).resolves.toEqual(SAVED);
    await expect(
      run(
        () => Promise.resolve(hub(500)),
        () => Promise.resolve(undefined),
      ),
    ).resolves.toEqual(hub(500));
  });

  it('a 4xx is the hub’s real answer and is passed on', async () => {
    await expect(
      run(
        () => Promise.resolve(hub(404)),
        () => Promise.resolve(SAVED),
      ),
    ).resolves.toEqual(hub(404));
  });

  it('nothing saved and a slow hub: waits for the hub past 3 seconds', async () => {
    const call = pending();
    let result: Res | undefined;
    void run(
      () => call.promise,
      () => Promise.resolve(undefined),
    ).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(result).toBeUndefined();
    call.resolve(hub());
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toEqual(hub());
  });

  it('nothing saved and the hub down: fails as the browser would without a worker', async () => {
    await expect(
      run(
        () => Promise.reject(new TypeError('Failed to fetch')),
        () => Promise.resolve(undefined),
      ),
    ).rejects.toThrow('Failed to fetch');
  });

  it('a broken cache with the hub down: the network failure, not a hang', async () => {
    await expect(
      run(
        () => Promise.reject(new TypeError('Failed to fetch')),
        () => Promise.reject(new Error('cache gone')),
      ),
    ).rejects.toThrow('Failed to fetch');
  });
});

describe('cache first (hashed build files)', () => {
  it('the saved copy, without asking the hub', async () => {
    const network = vi.fn(() => Promise.resolve(hub()));
    await expect(cacheFirst({ saved: () => Promise.resolve(SAVED), network })).resolves.toEqual(
      SAVED,
    );
    expect(network).not.toHaveBeenCalled();
  });

  it('not saved (or the cache fails): the hub', async () => {
    await expect(
      cacheFirst({
        saved: () => Promise.resolve(undefined),
        network: () => Promise.resolve(hub()),
      }),
    ).resolves.toEqual(hub());
    await expect(
      cacheFirst({
        saved: () => Promise.reject(new Error('cache gone')),
        network: () => Promise.resolve(hub()),
      }),
    ).resolves.toEqual(hub());
  });
});
