import { vi } from 'vitest';
import type { MenuDocument } from '@cassidys/contracts';

/**
 * A scripted `fetch` standing in for the hub API. Each route returns a status
 * and body; every call is recorded so tests can inspect request bodies and
 * headers.
 */
export interface RecordedCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface FakeResponse {
  status: number;
  body?: unknown;
}

export type RouteHandler = (call: RecordedCall) => FakeResponse;

export function envelope(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  return {
    status,
    body: { error: { code, message, retryable: false, requestId: 'req_test', ...extra } },
  };
}

/**
 * A settings section as the hub answers a save of `body`: what was sent, without the
 * `expectedRevision` it came with, at a new revision.
 */
export function savedSection<V extends object>(
  body: V,
  revision = 'r-saved',
): { source: 'SAVED'; revision: string; value: V } {
  const { expectedRevision: _sent, ...value } = body as V & { expectedRevision?: string };
  return { source: 'SAVED', revision, value: value as V };
}

/** The signed-in employee every test runs as unless it says otherwise. */
export const PRINCIPAL = {
  sessionId: 's-test',
  locationId: 'loc_hub',
  deviceId: 'd-test',
  employee: { id: 'e-owner', displayName: 'Owner (dev)', roleId: 'OWNER' },
  permissions: ['MENU_VIEW', 'MENU_EDIT', 'MENU_PUBLISH', 'DEVICE_REGISTER', 'STAFF_MANAGE'],
};

export class FakeHub {
  readonly calls: RecordedCall[] = [];
  private readonly routes = new Map<string, RouteHandler>();

  on(method: string, path: string, handler: RouteHandler | FakeResponse): this {
    this.routes.set(`${method} ${path}`, typeof handler === 'function' ? handler : () => handler);
    return this;
  }

  /** Common happy-path setup: a draft at `revision` and a published menu at `version`. */
  withDraft(document: MenuDocument, revision = 3): this {
    return this.on('GET', '/v1/admin/menu/draft', {
      status: 200,
      body: { revision, updatedAt: '2026-11-06T10:00:00.000Z', updatedBy: null, document },
    });
  }

  withPublished(document: MenuDocument, version = 2): this {
    return this.on('GET', '/v1/menu', {
      status: 200,
      body: {
        menuVersionId: '00000000-0000-7000-8000-000000000002',
        version,
        publishedAt: '2026-11-01T10:00:00.000Z',
        checksum: 'a'.repeat(64),
        document,
      },
    });
  }

  install(): void {
    if (!this.routes.has('GET /v1/auth/session')) {
      this.on('GET', '/v1/auth/session', { status: 200, body: PRINCIPAL });
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
        const call: RecordedCall = { method, url, headers, body };
        this.calls.push(call);
        const key = `${method} ${url.split('?')[0] ?? url}`;
        const handler =
          this.routes.get(key) ?? (() => envelope(404, 'NOT_FOUND', `${key} not found`));
        // Fastify's JSON parser refuses an empty body sent as application/json; so does this hub.
        const emptyJson =
          (headers['content-type'] ?? '').includes('application/json') &&
          (init?.body === undefined || init.body === '');
        const res = emptyJson
          ? envelope(
              400,
              'FST_ERR_CTP_EMPTY_JSON_BODY',
              "Body cannot be empty when content-type is set to 'application/json'",
            )
          : handler(call);
        await Promise.resolve();
        return new Response(res.body === undefined ? null : JSON.stringify(res.body), {
          status: res.status,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
  }

  callsTo(method: string, path: string): RecordedCall[] {
    return this.calls.filter((c) => c.method === method && c.url === path);
  }
}
