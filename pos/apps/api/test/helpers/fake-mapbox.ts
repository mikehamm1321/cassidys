import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Wave 12 (w49): a stand-in for Mapbox's Geocoding API on this PC only (`node:http` on port 0),
 * so the adapter is tested over a real HTTP connection and nothing ever reaches Mapbox.
 * Every request is recorded (path and query); the answer is whatever the test sets.
 */
export interface SeenRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  /** The raw request target, for "this text never appears" checks. */
  raw: string;
  headers: IncomingMessage['headers'];
}

export type FakeAnswer =
  | { status: number; body: string; contentType?: string }
  /** Accept the connection and never answer. */
  | 'hang';

export interface FakeMapbox {
  url: string;
  seen: SeenRequest[];
  answer: (request: SeenRequest) => FakeAnswer;
  close: () => Promise<void>;
}

export async function startFakeMapbox(): Promise<FakeMapbox> {
  const fake: FakeMapbox = {
    url: '',
    seen: [],
    answer: () => json(200, collection([])),
    close: () => Promise.resolve(),
  };
  const server: Server = createServer((req, res) => {
    const target = req.url ?? '/';
    const parsed = new URL(target, 'http://127.0.0.1');
    const seen: SeenRequest = {
      method: req.method ?? '',
      path: parsed.pathname,
      query: parsed.searchParams,
      raw: target,
      headers: req.headers,
    };
    fake.seen.push(seen);
    const answer = fake.answer(seen);
    if (answer === 'hang') return;
    res.writeHead(answer.status, { 'content-type': answer.contentType ?? 'application/json' });
    res.end(answer.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  fake.url = `http://127.0.0.1:${String(port)}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => {
        resolve();
      });
    });
  return fake;
}

export function json(status: number, value: unknown): FakeAnswer {
  return { status, body: JSON.stringify(value) };
}

export function collection(features: unknown[]): unknown {
  return { type: 'FeatureCollection', features, attribution: 'synthetic' };
}

export interface FeatureParts {
  featureType?: string;
  name?: string | undefined;
  addressName?: string;
  place?: string;
  regionCode?: string;
  postcode?: string;
  latitude?: number;
  longitude?: number;
  accuracy?: string | undefined;
  confidence?: string | undefined;
}

/** A Mapbox v6 feature built from synthetic parts, shaped as the v6 docs describe it. */
export function feature(parts: FeatureParts = {}): unknown {
  const latitude = parts.latitude ?? 36.9701;
  const longitude = parts.longitude ?? -122.0302;
  const name = 'name' in parts ? parts.name : '100 Synthetic Street';
  return {
    type: 'Feature',
    id: 'synthetic-feature',
    geometry: { type: 'Point', coordinates: [longitude, latitude] },
    properties: {
      mapbox_id: 'synthetic-feature',
      feature_type: parts.featureType ?? 'address',
      ...(name === undefined ? {} : { name }),
      full_address: `${name ?? ''}, Testville, California 95000, United States`,
      coordinates: {
        longitude,
        latitude,
        ...('accuracy' in parts
          ? parts.accuracy === undefined
            ? {}
            : { accuracy: parts.accuracy }
          : { accuracy: 'rooftop' }),
      },
      ...('confidence' in parts
        ? parts.confidence === undefined
          ? {}
          : { match_code: { confidence: parts.confidence, address_number: 'matched' } }
        : { match_code: { confidence: 'exact', address_number: 'matched' } }),
      context: {
        address: {
          address_number: '100',
          street_name: 'Synthetic Street',
          name: parts.addressName ?? '100 Synthetic Street',
        },
        street: { name: 'Synthetic Street' },
        postcode: { name: parts.postcode ?? '95000' },
        place: { name: parts.place ?? 'Testville' },
        region: { name: 'California', region_code: parts.regionCode ?? 'CA' },
        country: { name: 'United States', country_code: 'US' },
      },
    },
  };
}
