import type { GeocoderResult, GeocodingAddress } from '@cassidys/contracts';
import type { AddressSuggester, AddressSuggestQuery, Geocoder } from '@cassidys/domain';

/**
 * Wave 12 (w49, ADR-0016): Mapbox Geocoding v6 behind the hub's two address ports. Plain
 * `fetch` (injectable), no SDK, following the Twilio provider's shape.
 *
 * - Suggestions while a cashier types use Mapbox's default temporary mode: never `permanent`,
 *   and the hub keeps none of them (wave 11 rule).
 * - The stored lookup (the cache, the order's delivery evidence) sends `permanent=true`,
 *   which Mapbox bills per request. It is built only when the owner turns it on
 *   (`MAPBOX_STORED_LOOKUPS=on`, human gate H-SPEND); see `address-lookup.ts`.
 *
 * The request URL holds both the token and the customer's address (Mapbox takes the token as
 * a query parameter). So whatever goes wrong, the caller gets one fixed error that carries
 * neither the URL, the token, the address nor Mapbox's own text, and nothing here logs.
 */

/** A Mapbox access token: public `pk.` (safe in a browser) or secret `sk.` (hub only). */
export const MAPBOX_TOKEN_PATTERN = /^(?:pk|sk)\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}$/;
export const MAPBOX_API_ORIGIN = 'https://api.mapbox.com';
const FORWARD_PATH = '/search/geocode/v6/forward';
/** Mapbox's own caps on the free-text query (v6 docs). */
const MAX_QUERY_WORDS = 20;
const MAX_QUERY_CHARS = 256;
const MAX_LIMIT = 10;
/** Stored results are re-checked after a year; the cache keeps the last answer meanwhile. */
const STORED_FRESH_SECONDS = 31_536_000;
/** Accuracy values that place the pin on the building itself. */
const ROOFTOP_ACCURACY = new Set(['rooftop', 'parcel', 'point']);

export interface MapboxConfig {
  token: string;
  /** For tests only (a fake on this PC). Defaults to Mapbox. */
  baseUrl?: string | undefined;
  /** Injected so tests can stub it. Defaults to the global fetch. */
  fetch?: typeof fetch | undefined;
}

/** Every failure, whatever it was. Deliberately carries no cause and no detail. */
export class MapboxUnavailable extends Error {
  constructor() {
    super('The address lookup service did not answer');
    this.name = 'MapboxUnavailable';
  }
}

type Params = readonly (readonly [string, string])[];
type Forward = (params: Params, signal: AbortSignal) => Promise<readonly unknown[]>;

/**
 * The one HTTP call both ports share: GET the forward endpoint, return the GeoJSON features.
 * The token lives only in this closure (a logged provider object shows no token).
 */
function forwardClient(config: MapboxConfig): Forward {
  const { token } = config;
  const endpoint = `${(config.baseUrl ?? MAPBOX_API_ORIGIN).replace(/\/+$/u, '')}${FORWARD_PATH}`;
  const doFetch = config.fetch ?? globalThis.fetch.bind(globalThis);
  return async (params, signal) => {
    const search = new URLSearchParams();
    for (const [key, value] of params) search.set(key, value);
    search.set('access_token', token);
    let response: Response;
    try {
      response = await doFetch(`${endpoint}?${search.toString()}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        // A redirect would carry the token in the URL somewhere we did not choose.
        redirect: 'error',
        signal,
      });
    } catch {
      // fetch's own error names the URL (token and address): dropped on purpose.
      throw new MapboxUnavailable();
    }
    if (response.status !== 200) {
      // Mapbox's text is never read: 401, 403, 422 and 429 all quote the request.
      await response.body?.cancel().catch(() => undefined);
      throw new MapboxUnavailable();
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new MapboxUnavailable();
    }
    if (
      typeof body !== 'object' ||
      body === null ||
      (body as { type?: unknown }).type !== 'FeatureCollection' ||
      !Array.isArray((body as { features?: unknown }).features)
    )
      throw new MapboxUnavailable();
    return (body as { features: unknown[] }).features;
  };
}

/** Mapbox's free-text rules: no semicolons, at most 20 words and 256 characters. */
export function mapboxQueryText(text: string): string {
  return text
    .replaceAll(';', ' ')
    .trim()
    .split(/\s+/u)
    .slice(0, MAX_QUERY_WORDS)
    .join(' ')
    .slice(0, MAX_QUERY_CHARS)
    .trim();
}

/** Suggestions while typing: temporary mode, never stored, biased to the shop. */
export function mapboxSuggester(config: MapboxConfig): AddressSuggester {
  const forward = forwardClient(config);
  return {
    name: 'mapbox',
    suggest: async (query: AddressSuggestQuery, signal: AbortSignal) => {
      const limit = Math.min(Math.max(Math.trunc(query.limit), 1), MAX_LIMIT);
      const params: [string, string][] = [
        ['q', mapboxQueryText(query.text)],
        ['autocomplete', 'true'],
        ['country', 'us'],
        ['types', 'address'],
        ['limit', String(limit)],
        ['language', 'en'],
      ];
      if (query.near)
        params.push([
          'proximity',
          `${String(query.near.longitude)},${String(query.near.latitude)}`,
        ]);
      // Never `permanent`: these answers are shown once and kept nowhere.
      const features = await forward(params, signal);
      const out: unknown[] = [];
      for (const f of features) {
        const suggestion = suggestionFrom(f);
        if (suggestion) out.push(suggestion);
      }
      return out;
    },
  };
}

/**
 * The stored lookup: one structured, non-autocomplete request with `permanent=true`. Only the
 * street, city, state and ZIP are sent: never the unit (`line2`), never a name or phone.
 */
export function mapboxGeocoder(config: MapboxConfig): Geocoder {
  const forward = forwardClient(config);
  return {
    name: 'mapbox',
    storage: 'PERMANENT_ALLOWED',
    freshForSeconds: STORED_FRESH_SECONDS,
    locate: async (address: GeocodingAddress, signal: AbortSignal): Promise<GeocoderResult> => {
      const features = await forward(
        [
          ['address_line1', address.line1],
          ['place', address.city],
          ['region', address.region],
          ['postcode', address.postalCode],
          ['country', 'us'],
          ['autocomplete', 'false'],
          ['types', 'address'],
          ['limit', '1'],
          ['permanent', 'true'],
        ],
        signal,
      );
      return resultFrom(features[0]);
    },
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
function position(value: unknown): { latitude: number; longitude: number } | undefined {
  const c = record(value);
  const latitude = c?.['latitude'];
  const longitude = c?.['longitude'];
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return undefined;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return undefined;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return undefined;
  return { latitude, longitude };
}

/** One feature as a suggestion, or undefined when it has no street line. */
function suggestionFrom(raw: unknown) {
  const properties = record(record(raw)?.['properties']);
  if (!properties) return undefined;
  const context = record(properties['context']);
  const line1 = text(properties['name']) ?? text(record(context?.['address'])?.['name']);
  if (line1 === undefined) return undefined;
  const coordinates = position(properties['coordinates']);
  return {
    line1,
    city: text(record(context?.['place'])?.['name']) ?? '',
    region: text(record(context?.['region'])?.['region_code']) ?? '',
    postalCode: text(record(context?.['postcode'])?.['name']) ?? '',
    ...(coordinates ? { coordinates } : {}),
  };
}

/**
 * The first feature as the hub's result. Only an exact or high confidence address is a
 * MATCH, and only a building-level accuracy is ROOFTOP: the delivery zone check accepts only
 * ROOFTOP, and loosening that is the owner's call, not this adapter's.
 */
function resultFrom(raw: unknown): GeocoderResult {
  const properties = record(record(raw)?.['properties']);
  if (properties?.['feature_type'] !== 'address') return { kind: 'NO_MATCH' };
  const confidence = record(properties['match_code'])?.['confidence'];
  if (confidence === 'low') return { kind: 'NO_MATCH' };
  // `medium`, or an answer without a confidence we know: something was found, not trusted.
  if (confidence !== 'exact' && confidence !== 'high') return { kind: 'AMBIGUOUS' };
  const coordinates = position(properties['coordinates']);
  // A match we cannot place is an unreadable answer, not a match.
  if (!coordinates) throw new MapboxUnavailable();
  const accuracy = record(properties['coordinates'])?.['accuracy'];
  return {
    kind: 'MATCH',
    coordinates,
    precision:
      typeof accuracy === 'string' && ROOFTOP_ACCURACY.has(accuracy) ? 'ROOFTOP' : 'STREET',
  };
}
