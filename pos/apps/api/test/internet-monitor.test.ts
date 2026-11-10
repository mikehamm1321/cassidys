import { describe, expect, it } from 'vitest';
import { InternetMonitor } from '../src/health/internet';

/** A fetch that answers with `status`, or throws (no answer) when `status` is undefined. */
function fakeFetch(answers: (number | undefined)[]) {
  const calls: { url: string; method: string | undefined }[] = [];
  const impl = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: url instanceof Request ? url.url : url.toString(), method: init?.method });
    const status = answers.shift();
    if (status === undefined) return Promise.reject(new TypeError('fetch failed'));
    return Promise.resolve(new Response(null, { status }));
  }) as typeof fetch;
  return { impl, calls };
}

describe('internet monitor (BLUEPRINT §5.2, ADR-0009)', () => {
  it('is off without an address, and never asks anything', async () => {
    const { impl, calls } = fakeFetch([200]);
    const monitor = new InternetMonitor({ url: undefined, fetchImpl: impl });
    expect(monitor.state).toBe('off');
    expect(await monitor.check()).toBe('off');
    expect(calls).toHaveLength(0);
  });

  it('any answer is up, even a 401 or 404 from the address', async () => {
    const { impl, calls } = fakeFetch([401, 404]);
    const monitor = new InternetMonitor({ url: 'https://example.test/', fetchImpl: impl });
    expect(monitor.state).toBe('unknown');
    expect(await monitor.check()).toBe('up');
    expect(await monitor.check()).toBe('up');
    expect(calls[0]).toEqual({ url: 'https://example.test/', method: 'HEAD' });
  });

  it('two failures in a row are down; one answer brings it back; changes are reported once', async () => {
    const { impl } = fakeFetch([200, undefined, 200, undefined, undefined, undefined, 204]);
    const changes: string[] = [];
    const monitor = new InternetMonitor({
      url: 'https://example.test/',
      fetchImpl: impl,
      onChange: (s) => changes.push(s),
    });
    const seen = [];
    for (let i = 0; i < 7; i++) seen.push(await monitor.check());
    expect(seen).toEqual(['up', 'up', 'up', 'up', 'down', 'down', 'up']);
    expect(changes).toEqual(['up', 'down', 'up']);
  });

  it('an address that never answers in time counts as no answer', async () => {
    const hang = (async (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('timeout'));
        });
      })) as typeof fetch;
    const monitor = new InternetMonitor({
      url: 'https://example.test/',
      fetchImpl: hang,
      timeoutMs: 20,
      failuresToDown: 1,
    });
    expect(await monitor.check()).toBe('down');
  });
});
