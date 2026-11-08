import type { FastifyServerOptions } from 'fastify';
import type { AppConfig } from './config';

/**
 * Keys that must never appear in logs. Card data never enters the system at all
 * (BLUEPRINT §4 principle 5); these paths are defence in depth for staff PINs,
 * tokens, and customer PII (BLUEPRINT §14.3).
 */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers["x-device-token"]',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-device-token"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.pin',
  '*.token',
  '*.secret',
  '*.apiKey',
  '*.api_key',
  '*.card',
  '*.pan',
  '*.cvv',
  '*.cvc',
  '*.phone',
  '*.email',
  '*.address',
  '*.street',
];

export function loggerOptions(config: AppConfig): NonNullable<FastifyServerOptions['logger']> {
  const level =
    config.NODE_ENV === 'test' && config.LOG_LEVEL === 'info' ? 'silent' : config.LOG_LEVEL;
  return {
    level,
    serializers: { req: safeRequestLog },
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

/** Request URLs can contain customer phone searches. Never serialize their query or body. */
export function safeRequestLog(request: { method: string; url: string }) {
  return { method: request.method, url: request.url.split('?')[0] ?? '/' };
}
