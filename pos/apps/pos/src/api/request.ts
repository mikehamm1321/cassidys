import { authHeaders, signalSignedOut } from './session';

/**
 * One `fetch` wrapper for every hub call. Error responses are the BLUEPRINT
 * §11.1 envelope `{ error: { code, message, details?, retryable } }` and
 * surface as an `ApiError` so screens can branch on `status` and `code`.
 * A 401 anywhere but sign-in/pairing means the staff session is over, so the
 * shell is told to show the PIN screen again.
 */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly retryable = false,
  ) {
    super(message);
  }

  /** `details.retryAfterSeconds` from a 423 lockout, when present. */
  get retryAfterSeconds(): number | undefined {
    const details = this.details;
    if (typeof details !== 'object' || details === null) return undefined;
    const value = (details as Record<string, unknown>)['retryAfterSeconds'];
    return typeof value === 'number' ? value : undefined;
  }
}

/** Idempotency keys for POST /v1/orders and friends (BLUEPRINT §11.1). */
export function idempotencyKey(): string {
  return crypto.randomUUID();
}

export interface RequestInit {
  signal?: AbortSignal;
  /** Serialised as JSON. */
  body?: unknown;
  /** Adds an `Idempotency-Key` header with a fresh UUID. */
  idempotent?: boolean;
  headers?: Record<string, string>;
}

const ACCEPT_JSON = { accept: 'application/json' };
// Fastify rejects an empty body sent as application/json, so the type is set only with a body.
const SEND_JSON = { 'content-type': 'application/json' };

/** Routes whose 401 means "wrong credentials", not "your session ended". */
const CREDENTIAL_ROUTES = ['/v1/auth/pin', '/v1/devices/register'];

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function toApiError(response: Response, body: unknown): ApiError {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const err = body.error;
    if (typeof err === 'object' && err !== null) {
      const rec = err as Record<string, unknown>;
      return new ApiError(
        response.status,
        typeof rec['code'] === 'string' ? rec['code'] : 'UNKNOWN',
        typeof rec['message'] === 'string' ? rec['message'] : response.statusText,
        rec['details'],
        rec['retryable'] === true,
      );
    }
  }
  return new ApiError(response.status, 'UNKNOWN', `Request failed (${response.status})`);
}

export async function request<T>(method: string, url: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...ACCEPT_JSON,
    ...(init.body === undefined ? {} : SEND_JSON),
    ...authHeaders(),
    ...init.headers,
  };
  if (init.idempotent === true) headers['idempotency-key'] = idempotencyKey();
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      ...(init.signal ? { signal: init.signal } : {}),
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  } catch (cause) {
    throw new ApiError(
      0,
      'NETWORK',
      'Cannot reach the hub. Check the network and try again.',
      { cause: String(cause) },
      true,
    );
  }
  const body = await parseBody(response);
  if (!response.ok) {
    const error = toApiError(response, body);
    // PIN_INVALID is someone else's PIN typed wrong (a manager approving, the time clock):
    // the person signed in stays signed in.
    if (
      response.status === 401 &&
      error.code !== 'PIN_INVALID' &&
      !CREDENTIAL_ROUTES.some((route) => url.startsWith(route))
    ) {
      signalSignedOut(error.message);
    }
    throw error;
  }
  if (response.status === 204) return undefined as T;
  return body as T;
}
