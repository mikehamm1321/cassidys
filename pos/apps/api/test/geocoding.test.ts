import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { GeocodeCache, Geocoder } from '@cassidys/domain';
import type { CachedGeocode, GeocoderResult } from '@cassidys/contracts';
import { fakeClock } from '@cassidys/testing';
import { GeocodingService, sharedDeliveryLocator } from '../src/customers/geocoding';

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
    // N-9: another unit of the building is the same street address (review B2), so the
    // changed address here is another house number.
    expect(await service().locate({ ...address, line1: '102 Synthetic Street' })).toEqual({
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
  describe('N-9: a no-match is asked again after a day, a located address is not', () => {
    const yearLong = (): Geocoder => ({ ...provider, freshForSeconds: 31_536_000 });
    it.each(['NO_MATCH', 'AMBIGUOUS'] as const)(
      'asks the provider again a day and a second after a %s',
      async (kind) => {
        const source = yearLong();
        vi.mocked(source.locate).mockResolvedValue({ kind });
        expect(await service(source).locate(address)).toEqual({
          status: 'UNRESOLVED',
          reason: kind,
        });
        // Still the stored answer a second before the day is over.
        clock.advance(86_399_000);
        expect(await service(source).locate(address)).toEqual({
          status: 'UNRESOLVED',
          reason: kind,
        });
        expect(source.locate).toHaveBeenCalledOnce();
        // A day and a second after the answer; the provider has learned the street meanwhile.
        clock.advance(2000);
        vi.mocked(source.locate).mockResolvedValue(match);
        expect(await service(source).locate(address)).toMatchObject({
          status: 'MATCH',
          source: 'PROVIDER',
          stale: false,
        });
        expect(source.locate).toHaveBeenCalledTimes(2);
      },
    );
    it('does not ask again for a located address a day and a second later', async () => {
      const source = yearLong();
      await service(source).locate(address);
      clock.advance(86_401_000);
      expect(await service(source).locate(address)).toMatchObject({
        status: 'MATCH',
        source: 'CACHE',
        stale: false,
      });
      expect(source.locate).toHaveBeenCalledOnce();
      expect([...records.values()][0]?.freshUntil).toBe('2027-11-08T08:00:00.000Z');
    });
  });
  describe('N-9: one lookup per street address and per hub', () => {
    it('looks up two units of one building once', async () => {
      await service().locate({ ...address, line2: 'Apt 2' });
      expect(await service().locate({ ...address, line2: 'Apt 7' })).toMatchObject({
        status: 'MATCH',
        source: 'CACHE',
      });
      expect(await service().locate({ ...address, line2: '' })).toMatchObject({
        source: 'CACHE',
      });
      expect(provider.locate).toHaveBeenCalledOnce();
      expect(records.size).toBe(1);
    });
    it('the hub locator shares one lookup between two order saves at the same moment', async () => {
      let finish: (value: GeocoderResult) => void = () => undefined;
      provider.locate = vi.fn<Geocoder['locate']>(
        () =>
          new Promise<GeocoderResult>((resolve) => {
            finish = resolve;
          }),
      );
      const cacheFor = vi.fn(() => cache);
      // What the hub's order service is handed (app.ts): one locator for every save.
      const locate = sharedDeliveryLocator({
        clock,
        provider,
        locationId: () => 'loc-1',
        cacheFor,
      });
      const first = locate(address);
      const second = locate({ ...address, line2: 'Apt 9' });
      await vi.waitFor(() => {
        expect(provider.locate).toHaveBeenCalled();
      });
      finish(match);
      const [a, b] = await Promise.all([first, second]);
      expect(a).toEqual(b);
      expect(a).toMatchObject({ status: 'MATCH', source: 'PROVIDER' });
      expect(provider.locate).toHaveBeenCalledOnce();
      expect(cacheFor).toHaveBeenCalledOnce();
      expect(cacheFor).toHaveBeenCalledWith('loc-1');
    });
    it('the hub locator follows the location the hub resolved on start-up', async () => {
      let id = 'slug';
      const cacheFor = vi.fn(() => cache);
      const locate = sharedDeliveryLocator({ clock, provider, locationId: () => id, cacheFor });
      await locate(address);
      id = 'row-id';
      await locate(address);
      expect(cacheFor.mock.calls).toEqual([['slug'], ['row-id']]);
    });
  });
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
