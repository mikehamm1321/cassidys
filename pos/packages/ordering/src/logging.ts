import type { FastifyServerOptions } from 'fastify';

/**
 * How the ordering service logs (w87). The service is on the internet and holds customers'
 * names, phone numbers and addresses for a day, so a log line carries only what is needed
 * to run it: the method, the path, the status, timings and error codes. Adapted from the
 * hub's `apps/api/src/logging.ts` (copied, not imported: the service never depends on the
 * hub's code), and stricter in two ways: a database error keeps its code only, and the
 * visitor's address is not logged.
 *
 * Request bodies are never logged (the request serializer keeps the method and the path
 * only); redaction below is the second line, for anything our own code might log by name.
 */
const SENSITIVE_KEYS = [
  // What a customer sends: the person, how to reach them, where they are, what they wrote.
  'customer',
  'name',
  'customerName',
  'phone',
  'phoneNumber',
  'email',
  'address',
  'line1',
  'line2',
  'city',
  'postalCode',
  'instructions',
  'note',
  'notes',
  // A whole order as stored or as sent.
  'request',
  'body',
  'payload',
  'cart',
  // Secrets: the hub key, a status link's secret, the press key.
  'authorization',
  'token',
  'statusToken',
  'secret',
  'statusSecret',
  'hubKey',
  'apiKey',
  'idempotencyKey',
  // Card data never reaches this service; these are defence in depth.
  'card',
  'pan',
  'cvv',
  'cvc',
];

export const ORDERING_REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers["x-order-token"]',
  'req.headers["idempotency-key"]',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  // At the top and up to three levels down, as on the hub.
  ...SENSITIVE_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`, `*.*.*.${key}`]),
];

/** Where log lines go and from what level: a host's stdout by default, a test's own stream. */
export interface OrderingLogOptions {
  level?: string;
  stream?: { write(line: string): void };
}

export function orderingLoggerOptions(
  options: OrderingLogOptions = {},
): NonNullable<FastifyServerOptions['logger']> {
  return {
    level: options.level ?? 'info',
    serializers: { req: safeRequestLog, err: safeErrorLog, error: safeErrorLog },
    redact: { paths: [...ORDERING_REDACT_PATHS], censor: '[redacted]' },
    base: { service: 'cassidys-ordering' },
    ...(options.stream === undefined ? {} : { stream: options.stream }),
  };
}

/** A PostgreSQL error carries a five-character SQLSTATE code such as 23505 or 22P02. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

interface LoggedError {
  [key: string]: unknown;
  type: string;
  message: string;
  stack: string;
}

/**
 * An error as the log keeps it. A database error is kept by its code only: its message,
 * detail, stack and parameters can quote the values of a statement (a phone number, a
 * whole order). Any other error keeps its own fields of plain types, message and stack;
 * its cause and an AggregateError's inner errors are cleaned the same way.
 */
export function safeErrorLog(error: unknown, depth = 0): LoggedError {
  // Something thrown that is not an Error could be anything, a customer's words included.
  if (!(error instanceof Error)) return { type: 'Unknown', message: 'not an Error', stack: '' };
  const fields = error as Error & Record<string, unknown>;
  const code = fields['code'];
  if (typeof code === 'string' && SQLSTATE.test(code))
    return { type: 'DatabaseError', code, message: `database error ${code}`, stack: '' };
  const { detail: _detail, where: _where, parameters: _parameters, ...rest } = fields;
  const inner =
    depth >= 3
      ? {}
      : {
          ...(error.cause === undefined ? {} : { cause: safeErrorLog(error.cause, depth + 1) }),
          ...(error instanceof AggregateError
            ? { errors: (error.errors as unknown[]).map((e) => safeErrorLog(e, depth + 1)) }
            : {}),
        };
  return {
    ...Object.fromEntries(
      Object.entries(rest).filter(
        ([key, v]) =>
          !SENSITIVE_KEYS.includes(key) && ['string', 'number', 'boolean'].includes(typeof v),
      ),
    ),
    ...inner,
    type: error.name,
    message: error.message,
    stack: error.stack ?? '',
  };
}

/** The method and the path; never the query, the headers, the body or the visitor's address. */
export function safeRequestLog(request: { method: string; url: string }) {
  return { method: request.method, url: request.url.split('?')[0] ?? '/' };
}
