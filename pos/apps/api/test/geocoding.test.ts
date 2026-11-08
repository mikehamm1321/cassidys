import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { GeocodeCache, Geocoder } from '@cassidys/domain';
import type { CachedGeocode, GeocoderResult } from '@cassidys/contracts';
import { fakeClock } from '@cassidys/testing';
import { GeocodingService } from '../src/customers/geocoding';

const address = {
  line1: '100 Synthetic Street',
  line2: 'Apt 2',
  city: 'Testville',
  region: 'CA',
  postalCode: '95000',
  country: 'US',
};
const match: GeocoderResult = {
  kind: 'MATCH',
  coordinates: { latitude: 36.9, longitude: -121.7 },
  precision: 'ROOFTOP',
};
describe('geocoding cache and offline behavior', () => {
  const clock = fakeClock('2026-11-08T08:00:00Z');
  let records: Map<string, CachedGeocode>, cache: GeocodeCache, provider: Geocoder;
  const service = (source: Geocoder | undefined = provider) =>
    new GeocodingService({ cache, clock, provider: source, timeoutMs: 100 });
  beforeEach(() => {
    clock.set('2026-11-08T08:00:00Z');
    records = new Map();
    cache = {
      get: vi.fn<GeocodeCache['get']>((key) => Promise.resolve(records.get(key))),
      put: vi.fn<GeocodeCache['put']>((key, record) => {
        const existing = records.get(key);
        if (!existing || Date.parse(existing.lookedUpAt) < Date.parse(record.lookedUpAt))
          records.set(key, record);
        return Promise.resolve();
      }),
    };
    provider = {
      name: 'synthetic',
      storage: 'PERMANENT_ALLOWED',
      freshForSeconds: 60,
      locate: vi.fn().mockResolvedValue(match),
    };
  });
  afterEach(() => vi.useRealTimers());
  it('persists a match and a new service uses fresh cache without contacting a provider', async () => {
    expect(await service().locate(address)).toMatchObject({
      status: 'MATCH',
      source: 'PROVIDER',
      stale: false,
      coordinates: match.coordinates,
    });
    expect(await service().locate(address)).toMatchObject({
      status: 'MATCH',
      source: 'CACHE',
      stale: false,
    });
    expect(provider.locate).toHaveBeenCalledOnce();
    expect(cache.put).toHaveBeenCalledOnce();
  });
  it('returns last-known coordinates with explicit stale status during an internet outage', async () => {
    await service().locate(address);
    clock.advance(61_000);
    vi.mocked(provider.locate).mockRejectedValue(new Error('Sensitive provider request detail'));
    const result = await service().locate(address);
    expect(result).toMatchObject({
      status: 'MATCH',
      source: 'CACHE',
      stale: true,
      coordinates: match.coordinates,
    });
    expect(JSON.stringify(result)).not.toContain('Sensitive');
  });
  it('coalesces concurrent lookups of the same address and releases the request afterward', async () => {
    const resolver = service();
    const [first, second] = await Promise.all([
      resolver.locate(address),
      resolver.locate({ ...address, line1: ' 100 SYNTHETIC Street ' }),
    ]);
    expect(first).toEqual(second);
    expect(provider.locate).toHaveBeenCalledOnce();
    clock.advance(61_000);
    expect(await resolver.locate(address)).toMatchObject({ source: 'PROVIDER', stale: false });
    expect(provider.locate).toHaveBeenCalledTimes(2);
  });
  it('never guesses coordinates for an uncached or changed address when offline', async () => {
    await service().locate(address);
    vi.mocked(provider.locate).mockRejectedValue(new Error('offline'));
    expect(await service().locate({ ...address, line2: 'Apt 3' })).toEqual({
      status: 'UNRESOLVED',
      reason: 'UNAVAILABLE',
    });
  });
  it('supports persisted fallback with the provider disabled, and reports no configuration without cache', async () => {
    const disabled = new GeocodingService({ cache, clock, provider: undefined, timeoutMs: 100 });
    expect(await disabled.locate(address)).toEqual({
      status: 'UNRESOLVED',
      reason: 'NOT_CONFIGURED',
    });
    await service().locate(address);
    clock.advance(61_000);
    expect(await disabled.locate(address)).toMatchObject({
      status: 'MATCH',
      source: 'CACHE',
      stale: true,
    });
  });
  it.each(['NO_MATCH', 'AMBIGUOUS'] as const)(
    'replaces old coordinates with a definite %s instead of using them later during an outage',
    async (kind) => {
      await service().locate(address);
      clock.advance(61_000);
      vi.mocked(provider.locate).mockResolvedValue({ kind });
      expect(await service().locate(address)).toEqual({ status: 'UNRESOLVED', reason: kind });
      clock.advance(61_000);
      vi.mocked(provider.locate).mockRejectedValue(new Error('offline'));
      expect(await service().locate(address)).toEqual({ status: 'UNRESOLVED', reason: kind });
    },
  );
  it.each([91, Number.POSITIVE_INFINITY, Number.NaN])(
    'rejects invalid latitude %s without caching it',
    async (latitude) => {
      vi.mocked(provider.locate).mockResolvedValue({
        ...match,
        coordinates: { latitude, longitude: -121.7 },
      });
      expect(await service().locate(address)).toEqual({
        status: 'UNRESOLVED',
        reason: 'UNAVAILABLE',
      });
      expect(cache.put).not.toHaveBeenCalled();
    },
  );
  it('bounds a hung lookup, aborts it and ignores its late reply', async () => {
    vi.useFakeTimers();
    let finish: ((value: GeocoderResult) => void) | undefined;
    let signal: AbortSignal | undefined;
    provider.locate = vi.fn<Geocoder['locate']>((_address, abort) => {
      signal = abort;
      return new Promise<GeocoderResult>((resolve) => {
        finish = resolve;
      });
    });
    const pending = service().locate(address);
    await vi.advanceTimersByTimeAsync(101);
    expect(await pending).toEqual({ status: 'UNRESOLVED', reason: 'UNAVAILABLE' });
    expect(signal?.aborted).toBe(true);
    finish?.(match);
    await Promise.resolve();
    expect(cache.put).not.toHaveBeenCalled();
  });
  it('refuses a provider without explicit permanent-storage permission before sending an address', () => {
    const unlicensed = { ...provider, storage: 'TEMPORARY' } as unknown as Geocoder;
    expect(() => service(unlicensed)).toThrow(/storage/i);
    expect(provider.locate).not.toHaveBeenCalled();
  });
  it.each(['MATCH', 'FAIL'] as const)(
    'never returns superseded coordinates when an older request ends with %s',
    async (outcome) => {
      await service().locate(address);
      clock.advance(61_000);
      let resolveOld: (value: GeocoderResult) => void = () => {
        throw new Error('Provider has not started');
      };
      let rejectOld: (error: Error) => void = () => {
        throw new Error('Provider has not started');
      };
      let started: () => void = () => undefined;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const oldProvider: Geocoder = {
        ...provider,
        locate: () =>
          new Promise<GeocoderResult>((resolve, reject) => {
            resolveOld = resolve;
            rejectOld = reject;
            started();
          }),
      };
      const oldRequest = service(oldProvider).locate(address);
      await ready;
      clock.advance(1000);
      vi.mocked(provider.locate).mockResolvedValue({ kind: 'NO_MATCH' });
      expect(await service().locate(address)).toEqual({ status: 'UNRESOLVED', reason: 'NO_MATCH' });
      if (outcome === 'MATCH') resolveOld(match);
      else rejectOld(new Error('offline'));
      expect(await oldRequest).toEqual({ status: 'UNRESOLVED', reason: 'NO_MATCH' });
    },
  );
});
