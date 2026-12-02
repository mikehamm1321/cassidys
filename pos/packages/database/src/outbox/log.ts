/**
 * Log safety for processes that run beside the hub without its pino logger (wave 25: the
 * worker service, which wrote raw errors with console.error). The rules are the hub's
 * (apps/api/src/logging.ts): the same key list, censored the same way, and errors cleaned by
 * the same `safeErrorLog`. A test in apps/api checks the hub's redact paths are built from
 * this exact list, so the two cannot drift apart.
 */

/**
 * Keys that must never appear in logs: staff PINs, tokens, secrets, card fields (defence in
 * depth: card data never enters the system), and customer details (BLUEPRINT §14.3).
 * Matched exactly. Plain `name` is not on it: item and staff names make a log readable.
 */
export const HUB_SENSITIVE_LOG_KEYS: readonly string[] = [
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
  'customer',
  'caller',
  'note',
  'notes',
  'instructions',
  'TWILIO_API_KEY_SECRET',
  'apiKeySecret',
  'authorization',
];

export const LOG_CENSOR = '[redacted]';

/** A PostgreSQL error carries a five-character SQLSTATE code such as 23505 or 22P02. */
const SQLSTATE = /^[0-9A-Z]{5}$/;
/** What PostgreSQL quotes in a message is the offending value: `for type uuid: "+1831…"`. */
const QUOTED = /"[^"]*"/g;

export interface LoggedError {
  [key: string]: unknown;
  type: string;
  message: string;
  stack: string;
}

/**
 * An error as the log keeps it (the hub's M10-T02 rule). A database error's `detail`, `where`
 * and `parameters` quote the values involved: dropped; values quoted in its message and stack
 * are blanked. Only plain own fields (code, table, constraint) are kept; the cause and an
 * AggregateError's inner errors are cleaned the same way.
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

const SENSITIVE = new Set(HUB_SENSITIVE_LOG_KEYS);

/**
 * A copy of a log object with every sensitive key censored at any depth (the hub censors to
 * three levels down; deeper is stricter, never looser) and `err`/`error` cleaned first.
 */
export function redactLogObject(value: unknown, depth = 0): unknown {
  if (value instanceof Error) return redactLogObject(safeErrorLog(value), depth);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return '[deep]';
  if (Array.isArray(value)) return value.map((v) => redactLogObject(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE.has(key)) out[key] = LOG_CENSOR;
    else if ((key === 'err' || key === 'error') && depth === 0)
      out[key] = redactLogObject(safeErrorLog(v), depth + 1);
    else out[key] = redactLogObject(v, depth + 1);
  }
  return out;
}

export interface SafeLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/** pino's level numbers, so the hub's log tools read both processes' lines alike. */
const LEVELS = { info: 30, warn: 40, error: 50 } as const;

/**
 * A one-JSON-line-per-call logger shaped like the hub's pino lines (level, time, service,
 * msg), with the hub's redaction. No dependency: the worker service has no pino.
 */
export function createSafeLogger(options: {
  service: string;
  write: (line: string) => void;
  now: () => Date;
}): SafeLogger {
  const line = (level: keyof typeof LEVELS) => (obj: object, msg: string) => {
    const fields = redactLogObject(obj) as Record<string, unknown>;
    options.write(
      `${JSON.stringify({
        ...fields,
        level: LEVELS[level],
        time: options.now().getTime(),
        service: options.service,
        msg,
      })}\n`,
    );
  };
  return { info: line('info'), warn: line('warn'), error: line('error') };
}
