import { ApiError } from './errors';

/**
 * How the hub answers an error nobody turned into an ApiError (quality review, wave 24).
 *
 * A terminal's durable queue retries what the hub calls retryable, so the answer must say
 * whether trying again can help:
 * - a ZodError from a `.parse` inside a store fails the same way every time: 422, not
 *   retryable, and only the paths and issue codes are returned (an issue message can quote
 *   the value that failed);
 * - a lost or refused database connection, a serialization failure, a deadlock, an admin
 *   shutdown or a statement timeout is transient: 503, retryable;
 * - a unique violation the route did not handle is a conflict: 409, not retryable;
 * - anything else is a bug: the caller gets 500, not retryable (see `app.ts`).
 *
 * Routes with their own try/catch may use `classifyError(e) ?? e` to rethrow the same answer.
 */
export function classifyError(error: unknown): ApiError | undefined {
  if (error instanceof ApiError) return error;
  const zod = zodIssues(error);
  if (zod !== undefined)
    return ApiError.unprocessable(
      'UNPROCESSABLE',
      'The hub could not accept this request: some of its data is not valid.',
      { details: zod },
    );
  if (isTransientDatabaseError(error))
    return ApiError.unavailable('The hub cannot reach its database right now. Try again shortly.');
  if (sqlState(error) === '23505')
    return ApiError.conflict(
      'CONFLICT',
      'This was already saved, or clashes with something saved.',
    );
  return undefined;
}

/** SQLSTATE codes that a retry can clear (Postgres appendix A). Class 08 is checked apart. */
const TRANSIENT_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '57P01', // admin_shutdown (the database restarted)
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (still starting up)
  '57014', // query_canceled (statement_timeout)
]);

/** Node socket codes seen when the database is down or the connection dropped. */
const TRANSIENT_SOCKET_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

/** Messages pg and pg-pool use for connection trouble (they carry no code). */
const TRANSIENT_MESSAGES = [
  /^timeout exceeded when trying to connect$/i, // pg-pool connectionTimeoutMillis
  /^Connection terminated/i,
  /^Client has encountered a connection error and is not queryable$/i,
  /^Cannot use a pool after calling end on the pool$/i,
];

/** True when trying the same request again later can succeed. */
export function isTransientDatabaseError(error: unknown, depth = 0): boolean {
  if (typeof error !== 'object' || error === null || depth > 3) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (/^08[0-9A-Z]{3}$/.test(code) || TRANSIENT_SQLSTATES.has(code)) return true;
    if (TRANSIENT_SOCKET_CODES.has(code)) return true;
  }
  const message = (error as { message?: unknown }).message;
  if (typeof message === 'string' && TRANSIENT_MESSAGES.some((m) => m.test(message))) return true;
  // `connect ECONNREFUSED` on a dual-stack localhost arrives as an AggregateError.
  const inner = (error as { errors?: unknown }).errors;
  if (Array.isArray(inner) && inner.some((e) => isTransientDatabaseError(e, depth + 1)))
    return true;
  const cause = (error as { cause?: unknown }).cause;
  return cause !== undefined && isTransientDatabaseError(cause, depth + 1);
}

function sqlState(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

/**
 * The issues of a ZodError as `{ path, code }`, or undefined for any other error. Matched by
 * shape so a second copy of zod in another package is still recognised.
 */
function zodIssues(error: unknown): { path: string; code: string }[] | undefined {
  if (!(error instanceof Error) || error.name !== 'ZodError') return undefined;
  const issues = (error as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return undefined;
  return issues.map((issue: unknown) => {
    const { path, code } = (issue ?? {}) as { path?: unknown; code?: unknown };
    return {
      path: Array.isArray(path) ? path.map(String).join('.') : '',
      code: typeof code === 'string' ? code : 'invalid',
    };
  });
}
