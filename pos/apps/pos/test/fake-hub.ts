import { vi } from 'vitest';
import type { CartLine, MenuDocument, PricedLine } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';

/**
 * A scripted `fetch` standing in for the hub API (adapted from the admin
 * console's FakeHub). Each route returns a status and body; every call is
 * recorded so tests can inspect request bodies and headers. A route may also
 * fail like a dead network (`DOWN`), which `fetch` reports by rejecting.
 */
export interface RecordedCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface FakeResponse {
  /** 0 means "no answer": fetch rejects like an unreachable host. */
  status: number;
  body?: unknown;
}

export type RouteHandler = (call: RecordedCall) => FakeResponse;

/** The hub is not answering at all. */
export const DOWN: FakeResponse = { status: 0 };

/**
 * The hub took the connection and never answers: fetch stays pending until its signal
 * aborts (then rejects as a browser does). The call may have reached the hub.
 */
export const HANG: FakeResponse = { status: -1 };

export function envelope(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): FakeResponse {
  return {
    status,
    body: { error: { code, message, retryable: false, requestId: 'req_test', ...extra } },
  };
}

export const DEVICE_TOKEN = 'dev-token-1'; // secret-scan: allow
export const STAFF_TOKEN = 'staff-token-1'; // secret-scan: allow

export const EMPLOYEE = { id: 'e-owner', displayName: 'Owner (dev)', roleId: 'OWNER' };
export const CASHIER = { id: 'e-cashier', displayName: 'Cashier (dev)', roleId: 'CASHIER' };

export const PRINCIPAL = {
  sessionId: 's-test',
  locationId: 'loc_hub',
  deviceId: 'd-test',
  employee: EMPLOYEE,
  permissions: ['ORDER_CREATE', 'ORDER_EDIT'],
};

export function loginResponse(idleTimeoutSeconds = 120): FakeResponse {
  return {
    status: 201,
    body: {
      token: STAFF_TOKEN,
      session: {
        id: 's-test',
        employee: EMPLOYEE,
        permissions: PRINCIPAL.permissions,
        deviceId: 'd-test',
        expiresAt: '2026-11-08T07:00:00.000Z',
        idleTimeoutSeconds,
      },
    },
  };
}

export const ORDER_ID = '019a4b2c-0000-7000-8000-000000000001';

/** The pricing engine's kitchen prefixes (packages/pricing portions.ts ACTION_PRINT_PREFIX). */
const PRINT_PREFIX: Readonly<Record<string, string>> = {
  ADD: '',
  REMOVE: 'NO ',
  LIGHT: 'LIGHT ',
  EXTRA: 'XTRA ',
  DOUBLE: 'DBL ',
  SUBSTITUTE: 'SUB ',
  ON_SIDE: 'SIDE ',
};

/** A priced line the way the hub would return it, with made-up but consistent cents. */
export function pricedLine(menu: MenuDocument, line: CartLine, unitCents: number): PricedLine {
  const item = menu.items.find((i) => i.id === line.itemId);
  const variant = item?.variants.find((v) => v.id === line.variantId);
  return {
    lineId: line.lineId ?? 'l-?',
    itemId: line.itemId,
    itemName: item?.name ?? line.itemId,
    variantId: line.variantId,
    variantName: variant?.name ?? line.variantId,
    sizeKey: variant?.sizeKey ?? 'regular',
    quantity: line.quantity,
    taxCategoryId: 'prepared_food',
    components: [{ kind: 'BASE', label: item?.name ?? '', cents: unitCents }],
    unitCents,
    extendedCents: unitCents * line.quantity,
    discountCents: 0,
    taxableCents: unitCents * line.quantity,
    toppingCount: 0,
    kitchen: {
      // Named as the pricing engine names it: no size word on a one-size item.
      name:
        item?.variants.length === 1 && variant?.sizeKey === 'regular'
          ? item.name
          : `${variant?.name ?? line.variantId} ${item?.name ?? line.itemId}`,
      // Labelled as the pricing engine prints them: the action is in the label.
      modifiers: line.modifiers.map((m) => {
        const mod = menu.modifiers.find((x) => x.id === m.modifierId);
        const label = mod?.printLabel ?? mod?.name ?? m.modifierId;
        return {
          label:
            m.action === 'REMOVE'
              ? `NO ${label.toUpperCase()}`
              : `${PRINT_PREFIX[m.action] ?? ''}${label}`,
          portion: m.portion,
          action: m.action,
        };
      }),
    },
  };
}

/** An empty draft the way POST /v1/orders answers; the shell reads only a few fields. */
export function draftSnapshot(fulfillment: Record<string, unknown>, revision = 1) {
  return {
    id: ORDER_ID,
    locationId: 'loc_hub',
    revision,
    channel: 'COUNTER',
    fulfillment,
    fulfillmentStatus: 'DRAFT',
    paymentStatus: 'UNPAID',
    displayNumber: null,
    businessDate: null,
    cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
    menuVersionId: '00000000-0000-7000-8000-000000000002',
    pricedAt: '2026-11-06T18:00:00.000Z',
    submittedAt: null,
    quote: {
      ok: true,
      lines: [],
      adjustments: [],
      fees: [],
      taxes: [],
      subtotalCents: 0,
      discountCents: 0,
      feeCents: 0,
      taxCents: 0,
      totalCents: 0,
      explanation: [],
      complimentary: [],
      suggestions: [],
      warnings: [],
    },
    createdBy: { deviceId: 'd-test', employeeId: EMPLOYEE.id },
    createdAt: '2026-11-06T18:00:00.000Z',
    updatedAt: '2026-11-06T18:00:00.000Z',
  };
}

export class FakeHub {
  readonly calls: RecordedCall[] = [];
  private readonly routes = new Map<string, RouteHandler>();

  on(method: string, path: string, handler: RouteHandler | FakeResponse): this {
    this.routes.set(`${method} ${path}`, typeof handler === 'function' ? handler : () => handler);
    return this;
  }

  /** Health, menu, employees, PIN login (1234 for the owner), logout: the usual happy path. */
  withAuth(): this {
    return this.on('GET', '/v1/health', {
      status: 200,
      body: { status: 'ok', location: { id: 'loc_hub', name: "Cassidy's Pizza · Test St" } },
    })
      .on('GET', '/v1/menu', {
        status: 200,
        body: {
          menuVersionId: '00000000-0000-7000-8000-000000000002',
          version: 2,
          document: cassidysMenu('loc_hub'),
        },
      })
      .on('GET', '/v1/auth/employees', { status: 200, body: { employees: [EMPLOYEE, CASHIER] } })
      .on('POST', '/v1/auth/pin', (call) =>
        (call.body as { pin: string }).pin === '1234'
          ? loginResponse()
          : envelope(401, 'PIN_INVALID', 'Wrong PIN'),
      )
      .on('POST', '/v1/auth/logout', { status: 204 })
      .on('GET', '/v1/auth/session', { status: 200, body: PRINCIPAL });
  }

  /** POST /v1/orders echoes the requested fulfillment back as a draft. */
  withOrders(): this {
    return this.on('POST', '/v1/orders', (call) => ({
      status: 201,
      body: draftSnapshot((call.body as { fulfillment: Record<string, unknown> }).fulfillment),
    })).on('POST', `/v1/orders/${ORDER_ID}/cancel`, () => ({
      status: 200,
      body: { ...draftSnapshot({ type: 'PICKUP' }, 2), fulfillmentStatus: 'CANCELED' },
    }));
  }

  install(): void {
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
        if (res.status === 0) throw new TypeError('Failed to fetch');
        if (res.status === -1)
          return new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          });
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
