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

/** How long a command or a read waits for the hub before it counts as "no answer". */
export const REQUEST_TIMEOUT_MS = 8_000;
/** How long the health probe behind the Hub light waits. */
export const HEALTH_TIMEOUT_MS = 5_000;

export interface Deadline {
  /** Aborts when the time is up, or on `abort()`. */
  signal: AbortSignal;
  /** True when it was the time limit that aborted. */
  timedOut: () => boolean;
  /** Stops the clock; call once the answer is in. */
  done: () => void;
  /** Gives up now (a screen that went away). */
  abort: () => void;
}

/**
 * A time limit for one hub call: the one helper behind every hub call's limit (request,
 * the printer light). Plain timers, not `AbortSignal.timeout`, so tests drive it with
 * fake timers.
 */
export function deadline(ms: number): Deadline {
  const controller = new AbortController();
  let expired = false;
  const timer = Number.isFinite(ms)
    ? setTimeout(() => {
        expired = true;
        controller.abort(new DOMException('The hub did not answer in time', 'TimeoutError'));
      }, ms)
    : undefined;
  const done = () => {
    if (timer !== undefined) clearTimeout(timer);
  };
  return {
    signal: controller.signal,
    timedOut: () => expired,
    done,
    abort: () => {
      done();
      controller.abort();
    },
  };
}

/** Rejects when `signal` aborts; never settles otherwise (for `Promise.race`). */
function whenAborted(signal: AbortSignal): Promise<never> {
  const settled = new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });
  // Raced, and once the answer is in nobody waits on it: no unhandled rejection.
  settled.catch(() => undefined);
  return settled;
}

export interface RequestInit {
  signal?: AbortSignal;
  /** Serialised as JSON. */
  body?: unknown;
  /** Adds an `Idempotency-Key` header with a fresh UUID. */
  idempotent?: boolean;
  headers?: Record<string, string>;
  /**
   * How long to wait for the whole answer (default `REQUEST_TIMEOUT_MS`). Running out is
   * reported exactly like a dead network (status 0, `NETWORK`): for a command that may have
   * reached the hub that means "answer unknown", so callers resend with the same key.
   */
  timeoutMs?: number;
}

/** No answer: the network failed, or the hub took the call and never replied in time. */
function noAnswer(cause: unknown, timedOut: boolean): ApiError {
  return new ApiError(
    0,
    'NETWORK',
    'Cannot reach the hub. Check the network and try again.',
    { cause: String(cause), ...(timedOut ? { timedOut: true } : {}) },
    true,
  );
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
  const limit = deadline(init.timeoutMs ?? REQUEST_TIMEOUT_MS);
  // A caller's own signal (a screen that may unmount) goes to fetch as it is; without one,
  // running out of time also aborts the fetch. Either way the call stops waiting.
  const expired = whenAborted(limit.signal);
  let response: Response;
  let body: unknown;
  try {
    // The limit covers the body too: a hub that sends headers and then stalls is no answer.
    try {
      response = await Promise.race([
        fetch(url, {
          method,
          signal: init.signal ?? limit.signal,
          headers,
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        }),
        expired,
      ]);
      body = await Promise.race([parseBody(response), expired]);
    } catch (cause) {
      throw noAnswer(cause, limit.timedOut());
    }
  } finally {
    limit.done();
  }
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
