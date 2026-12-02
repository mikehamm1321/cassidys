import {
  CachedGeocodeSchema,
  GeocoderResultSchema,
  GeocodingAddressSchema,
  type AddressLocation,
  type CachedGeocode,
  type GeocodingAddress,
} from '@cassidys/contracts';
import {
  addressCacheKey,
  geocodeFreshForSeconds,
  type Clock,
  type Geocoder,
  type GeocodeCache,
} from '@cassidys/domain';

export interface GeocodingDeps {
  clock: Clock;
  cache: GeocodeCache;
  provider: Geocoder | undefined;
  timeoutMs?: number;
}
/**
 * N-9 (review B3): one GeocodingService for every order save on this hub, so two terminals
 * saving the same new address at once share one provider lookup (its in-flight guard only
 * spans calls on one instance). One per location id, read at each call: the hub resolves its
 * location row on start-up.
 */
export function sharedDeliveryLocator(input: {
  clock: Clock;
  provider: Geocoder | undefined;
  locationId: () => string;
  cacheFor: (locationId: string) => GeocodeCache;
}): (address: GeocodingAddress) => Promise<AddressLocation> {
  const services = new Map<string, GeocodingService>();
  return (address) => {
    const locationId = input.locationId();
    let service = services.get(locationId);
    if (service === undefined) {
      service = new GeocodingService({
        cache: input.cacheFor(locationId),
        clock: input.clock,
        provider: input.provider,
      });
      services.set(locationId, service);
    }
    return service.locate(address);
  };
}

/** Hub-only lookup. No adapter/account enabled by default; no coverage or pricing inferred. */
export class GeocodingService {
  private readonly inFlight = new Map<string, Promise<AddressLocation>>();
  private readonly timeoutMs: number;
  constructor(private readonly deps: GeocodingDeps) {
    this.timeoutMs = deps.timeoutMs ?? 4000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 30_000)
      throw new Error('Invalid geocoding timeout');
    const provider = deps.provider;
    if (
      provider &&
      (provider.storage !== 'PERMANENT_ALLOWED' ||
        !provider.name ||
        provider.name.length > 100 ||
        !Number.isSafeInteger(provider.freshForSeconds) ||
        provider.freshForSeconds < 1 ||
        provider.freshForSeconds > 31_536_000)
    )
      throw new Error('Geocoder needs explicit permanent storage permission and bounded freshness');
  }
  locate(address: GeocodingAddress): Promise<AddressLocation> {
    const input = GeocodingAddressSchema.parse(address),
      key = addressCacheKey(input);
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const work = this.lookup(key, input).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, work);
    return work;
  }
  private result(
    record: CachedGeocode,
    source: 'CACHE' | 'PROVIDER',
    stale: boolean,
  ): AddressLocation {
    if (record.result.kind !== 'MATCH') return { status: 'UNRESOLVED', reason: record.result.kind };
    return {
      status: 'MATCH',
      coordinates: record.result.coordinates,
      precision: record.result.precision,
      provider: record.provider,
      lookedUpAt: record.lookedUpAt,
      freshUntil: record.freshUntil,
      source,
      stale,
    };
  }
  private async lookup(key: string, address: GeocodingAddress): Promise<AddressLocation> {
    const now = this.deps.clock.now(),
      stored = await this.deps.cache.get(key);
    const cached = stored ? CachedGeocodeSchema.parse(stored) : undefined;
    if (
      cached &&
      Date.parse(cached.lookedUpAt) <= now.getTime() &&
      Date.parse(cached.freshUntil) > now.getTime()
    )
      return this.result(cached, 'CACHE', false);
    const fallback = async (reason: 'NOT_CONFIGURED' | 'UNAVAILABLE'): Promise<AddressLocation> => {
      // Another service instance may have superseded the initial observation while we waited.
      const latest = await this.deps.cache.get(key);
      return latest
        ? this.result(CachedGeocodeSchema.parse(latest), 'CACHE', this.stale(latest))
        : { status: 'UNRESOLVED', reason };
    };
    const provider = this.deps.provider;
    if (!provider) return fallback('NOT_CONFIGURED');
    const raw = await this.request(provider, address);
    const parsed = GeocoderResultSchema.safeParse(raw);
    if (!parsed.success) return fallback('UNAVAILABLE');
    const record: CachedGeocode = {
      provider: provider.name,
      storage: 'PERMANENT_ALLOWED',
      lookedUpAt: now.toISOString(),
      // N-9 (review B1): a no-match or ambiguous answer is asked again after a day.
      freshUntil: new Date(
        now.getTime() + geocodeFreshForSeconds(parsed.data, provider.freshForSeconds) * 1000,
      ).toISOString(),
      result: parsed.data,
    };
    // Definite no-match/ambiguity replaces any old coordinates for the same address.
    await this.deps.cache.put(key, record);
    const winner = CachedGeocodeSchema.parse(await this.deps.cache.get(key));
    return this.result(
      winner,
      JSON.stringify(winner) === JSON.stringify(record) ? 'PROVIDER' : 'CACHE',
      this.stale(winner),
    );
  }
  private stale(record: CachedGeocode): boolean {
    const now = this.deps.clock.now().getTime();
    return Date.parse(record.lookedUpAt) > now || Date.parse(record.freshUntil) <= now;
  }
  private request(provider: Geocoder, address: GeocodingAddress): Promise<unknown> {
    const controller = new AbortController();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        controller.abort();
        finish(undefined);
      }, this.timeoutMs);
      void Promise.resolve()
        .then(() => provider.locate(address, controller.signal))
        .then(finish, () => {
          finish(undefined);
        });
    });
  }
}
