import type { ZodType } from 'zod';

/** Preserve a known rollback refusal through routes that sanitize unknown database errors. */
export function rethrowClosedBusinessDay(error: unknown): void {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'PBD01')
    throw ApiError.conflict(
      'BUSINESS_DAY_CLOSED',
      'This business day is closed. New orders, payments and No sale must wait until the next business day.',
    );
}

/**
 * Error format for every API response (BLUEPRINT §11.1):
 *   { error: { code, message, details?, path?, retryable, requestId } }
 */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
    path?: string;
    retryable: boolean;
    requestId: string;
  };
}

export interface ApiErrorOptions {
  details?: unknown;
  path?: string;
  retryable?: boolean;
  cause?: unknown;
}

/** An error the API deliberately returns to a client. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly details: unknown;
  readonly path: string | undefined;
  readonly retryable: boolean;

  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    options: ApiErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.details = options.details;
    this.path = options.path;
    this.retryable = options.retryable ?? false;
  }

  static badRequest(code: string, message: string, options?: ApiErrorOptions): ApiError {
    return new ApiError(400, code, message, options);
  }
  static unauthorized(message = 'Authentication required'): ApiError {
    return new ApiError(401, 'UNAUTHENTICATED', message);
  }
  static forbidden(message = 'Not allowed'): ApiError {
    return new ApiError(403, 'FORBIDDEN', message);
  }
  static notFound(what: string): ApiError {
    return new ApiError(404, 'NOT_FOUND', `${what} not found`);
  }
  static conflict(code: string, message: string, options?: ApiErrorOptions): ApiError {
    return new ApiError(409, code, message, options);
  }
  static unprocessable(code: string, message: string, options?: ApiErrorOptions): ApiError {
    return new ApiError(422, code, message, options);
  }
  static unavailable(message: string): ApiError {
    return new ApiError(503, 'SERVICE_UNAVAILABLE', message, { retryable: true });
  }
}

/**
 * Validate `value` with a Zod schema. On failure throws a 400 `VALIDATION_FAILED`
 * ApiError whose details list each issue as { path, message, code }.
 */
export function parseWith<T>(schema: ZodType<T>, value: unknown, where: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map((i) => ({
    path: i.path.map(String).join('.'),
    message: i.message,
    code: i.code,
  }));
  throw ApiError.badRequest('VALIDATION_FAILED', `Invalid ${where}`, {
    details: { issues },
    path: where,
  });
}
