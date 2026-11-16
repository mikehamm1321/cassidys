import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { StatusState } from '@cassidys/ui';
import {
  NEW_BUILD_CHECK_MS,
  canUpdateNow,
  compareBuilds,
  fetchServedPage,
  scriptsInHtml,
  updateAction,
  useNewBuild,
  type UpdateSituation,
} from '../src/shell/useNewBuild';

/** Job 2 (w84): a terminal left open notices a new build. */
const BASE = 'http://hub.local/pos/';
const page = (...srcs: string[]) =>
  `<!doctype html><html><head>${srcs
    .map((src) => `<script type="module" crossorigin src="${src}"></script>`)
    .join('')}<link rel="stylesheet" href="/pos/assets/index-aaa.css"></head><body></body></html>`;
const RUNNING = ['http://hub.local/pos/assets/index-B1x2.js'];

describe('comparing builds', () => {
  it('reads the module scripts of a page as absolute URLs, ignoring other scripts', () => {
    expect(
      scriptsInHtml(
        `${page('/pos/assets/index-B1x2.js', './assets/vendor-9z.js')}<script src="/old.js"></script>`,
        BASE,
      ),
    ).toEqual([
      'http://hub.local/pos/assets/index-B1x2.js',
      'http://hub.local/pos/assets/vendor-9z.js',
    ]);
  });

  it('the same scripts are the same build; a different hash is a new one', () => {
    expect(compareBuilds(RUNNING, scriptsInHtml(page('/pos/assets/index-B1x2.js'), BASE))).toBe(
      'same',
    );
    expect(compareBuilds(RUNNING, scriptsInHtml(page('/pos/assets/index-C7k9.js'), BASE))).toBe(
      'new',
    );
    expect(compareBuilds(['b', 'a'], ['a', 'b', 'a'])).toBe('same');
    expect(compareBuilds(['a'], ['a', 'b'])).toBe('new');
  });

  it('a page with no module script, or nothing running to compare, is unknown', () => {
    expect(compareBuilds(RUNNING, scriptsInHtml('<h1>502 Bad Gateway</h1>', BASE))).toBe('unknown');
    expect(compareBuilds([], RUNNING)).toBe('unknown');
  });
});

describe('what a new build does on this terminal', () => {
  const at = (s: Partial<UpdateSituation>): UpdateSituation => ({
    ready: true,
    signedIn: false,
    orderOpen: false,
    queued: 0,
    memoryOnly: false,
    ...s,
  });
  it('nobody signed in: reloads by itself, unless changes wait or it keeps them in memory', () => {
    expect(updateAction(at({}))).toBe('reload');
    expect(updateAction(at({ queued: 2 }))).toBe('none');
    expect(updateAction(at({ memoryOnly: true }))).toBe('none');
    expect(updateAction(at({ ready: false }))).toBe('none');
  });
  it('someone signed in: a notice; Update now only with no order open and nothing queued', () => {
    expect(updateAction(at({ signedIn: true }))).toBe('notice');
    expect(canUpdateNow(at({ signedIn: true }))).toBe(true);
    expect(canUpdateNow(at({ signedIn: true, orderOpen: true }))).toBe(false);
    expect(canUpdateNow(at({ signedIn: true, queued: 1 }))).toBe(false);
    expect(canUpdateNow(at({ signedIn: true, ready: false }))).toBe(false);
  });
});

describe('useNewBuild', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const mount = (fetchPage: () => Promise<{ html: string; url: string } | undefined>) =>
    renderHook(
      ({ hub }: { hub: StatusState }) => useNewBuild({ hub, fetchPage, running: () => RUNNING }),
      {
        initialProps: { hub: 'ok' as StatusState },
      },
    );

  it('looks every 5 minutes, and says so only once a different build is served', async () => {
    const served = vi
      .fn<() => Promise<{ html: string; url: string } | undefined>>()
      .mockResolvedValueOnce({ html: page('/pos/assets/index-B1x2.js'), url: BASE })
      .mockResolvedValueOnce(undefined) // the fetch failed: unknown
      .mockResolvedValueOnce({ html: '<p>Hub starting</p>', url: BASE }) // no script: unknown
      .mockResolvedValue({ html: page('/pos/assets/index-C7k9.js'), url: BASE });
    const hook = mount(served);
    expect(served).not.toHaveBeenCalled();
    for (let i = 1; i <= 3; i += 1) {
      await act(() => vi.advanceTimersByTimeAsync(NEW_BUILD_CHECK_MS));
      expect(served).toHaveBeenCalledTimes(i);
      expect(hook.result.current).toBe(false);
    }
    await act(() => vi.advanceTimersByTimeAsync(NEW_BUILD_CHECK_MS));
    expect(hook.result.current).toBe(true);
    // Found: no more looking.
    await act(() => vi.advanceTimersByTimeAsync(NEW_BUILD_CHECK_MS * 3));
    expect(served).toHaveBeenCalledTimes(4);
  });

  it('looks at once when the hub comes back after being away', async () => {
    const served = vi
      .fn()
      .mockResolvedValue({ html: page('/pos/assets/index-C7k9.js'), url: BASE });
    const hook = mount(served);
    hook.rerender({ hub: 'unknown' });
    hook.rerender({ hub: 'ok' });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(served).not.toHaveBeenCalled(); // not away: nothing to look at yet
    hook.rerender({ hub: 'down' });
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(served).not.toHaveBeenCalled();
    hook.rerender({ hub: 'ok' });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(served).toHaveBeenCalledTimes(1);
    expect(hook.result.current).toBe(true);
  });

  it('fetches the app page past every cache', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(page('/assets/index-1.js'), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const served = await fetchServedPage();
    expect(served?.html).toContain('index-1.js');
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ cache: 'no-store' });
    fetch.mockResolvedValue(new Response('down', { status: 503 }));
    expect(await fetchServedPage()).toBeUndefined();
    fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await fetchServedPage()).toBeUndefined();
  });
});
