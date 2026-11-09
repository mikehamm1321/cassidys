import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useReaderHealth } from '../src/shell/useReaderHealth';
import { DOWN, FakeHub } from './fake-hub';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

const reader = (state: string) => ({
  status: 200,
  body: { state, checkedAt: '2026-11-11T19:00:00.000Z' },
});

describe('header Reader light (M6-T05d)', () => {
  it.each([
    ['ONLINE', 'ok', /ready/],
    ['BUSY', 'ok', /busy with a payment/],
    ['OFFLINE', 'down', /offline/],
    ['UNKNOWN', 'unknown', /unavailable/],
  ])('shows a %s reader as %s', async (state, light, detail) => {
    hub.on('GET', '/v1/card-reader', reader(state)).install();
    const { result } = renderHook(() => useReaderHealth(true, true));
    await waitFor(() => {
      expect(result.current.state).toBe(light);
    });
    expect(result.current.detail).toMatch(detail);
  });

  it('says unknown when the hub does not answer', async () => {
    hub.on('GET', '/v1/card-reader', DOWN).install();
    const { result } = renderHook(() => useReaderHealth(true, true));
    await waitFor(() => {
      expect(hub.callsTo('GET', '/v1/card-reader')).toHaveLength(1);
    });
    expect(result.current).toMatchObject({ state: 'unknown', detail: /hub connection/ });
  });

  it('never asks when card payments are off or nobody is signed in', async () => {
    hub.on('GET', '/v1/card-reader', reader('ONLINE')).install();
    const off = renderHook(() => useReaderHealth(true, false));
    expect(off.result.current.detail).toMatch(/not set up/);
    renderHook(() => useReaderHealth(false, true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(hub.callsTo('GET', '/v1/card-reader')).toHaveLength(0);
  });
});
