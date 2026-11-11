import type { FastifyServerOptions } from 'fastify';
import type { AppConfig } from './config';

/**
 * Keys that must never appear in logs. Card data never enters the system at all
 * (BLUEPRINT §4 principle 5); these paths are defence in depth for staff PINs,
 * tokens, and customer PII (BLUEPRINT §14.3). Matched exactly, so the usual variants of
 * the same idea are listed too (M10-T02). Plain `name` is not: item and staff names are
 * what make a log readable; a customer's name is logged under the names below.
 */
const SENSITIVE_KEYS = [
  'password',
  'pin',
  'pinCode',
  'token',
  'accessToken',
  'secret',
  'apiKey',
  'api_key',
  'card',
  'pan',
  'cvv',
  'cvc',
  'phone',
  'phoneNumber',
  'callerPhone',
  'caller_phone',
  'callerName',
  'caller_name',
  'customerName',
  'customer_name',
  'email',
  'address',
  'street',
  'deliveryAddress',
  'callerAddress',
  'caller_address',
  'line1',
  'line2',
  'postalCode',
  // M10-T08: a whole customer or caller object, private notes and delivery instructions.
  'customer',
  'caller',
  'note',
  'notes',
  'instructions',
  // Q-65: the Twilio API key secret, under its setting's name and the provider's.
  'TWILIO_API_KEY_SECRET',
  'apiKeySecret',
  'authorization',
];

export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers["x-device-token"]',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  // At the top and up to three levels down (M10-T02).
  ...SENSITIVE_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`, `*.*.*.${key}`]),
];

export function loggerOptions(config: AppConfig): NonNullable<FastifyServerOptions['logger']> {
  const level =
    config.NODE_ENV === 'test' && config.LOG_LEVEL === 'info' ? 'silent' : config.LOG_LEVEL;
  return {
    level,
    // `error` too: an error logged under that name must be cleaned like `err`.
    serializers: { req: safeRequestLog, err: safeErrorLog, error: safeErrorLog },
    redact: { paths: [...REDACT_PATHS], censor: '[redacted]' },
    base: { service: 'cassidys-hub-api', locationId: config.LOCATION_ID },
    ...(config.NODE_ENV === 'development'
      ? {
          transport: {
            target: 'pino-pretty',
            options: { translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname,service' },
          },
        }
      : {}),
  };
}

/** A PostgreSQL error carries a five-character SQLSTATE code such as 23505 or 22P02. */
const SQLSTATE = /^[0-9A-Z]{5}$/;
/** What PostgreSQL quotes in a message is the offending value: `for type uuid: "+1831…"`. */
const QUOTED = /"[^"]*"/g;

/**
 * M10-T02: an error as the log keeps it. A database error's `detail`, `where` and
 * `parameters` quote the values involved (a clashing phone number, a statement's
 * arguments): dropped; values it quotes in its message are blanked, in the stack too. The
 * code, constraint, table and stack are enough to debug it. The cause and an AggregateError's
 * inner errors are kept, cleaned the same way (`fetch failed` hides the real reason there).
 */
export function safeErrorLog(error: unknown, depth = 0): LoggedError {
  if (!(error instanceof Error)) return { type: 'Unknown', message: String(error), stack: '' };
  const {
    detail: _detail,
    where: _where,
    parameters: _parameters,
    ...rest
  } = error as Error & Record<string, unknown>;
  const fromDatabase = typeof rest['code'] === 'string' && SQLSTATE.test(rest['code']);
  const clean = (text: string) => (fromDatabase ? text.replace(QUOTED, '"[redacted]"') : text);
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
      Object.entries(rest).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)),
    ),
    ...inner,
    type: error.name,
    message: clean(error.message),
    stack: clean(error.stack ?? ''),
  };
}

interface LoggedError {
  [key: string]: unknown;
  type: string;
  message: string;
  stack: string;
}

/** Request URLs can contain customer phone searches. Never serialize their query or body. */
export function safeRequestLog(request: { method: string; url: string }) {
  return { method: request.method, url: request.url.split('?')[0] ?? '/' };
}
