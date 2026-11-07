/** Hub API (Fastify): orders, menu, kitchen, payments, WebSocket hub */
export const PACKAGE_NAME = '@cassidys/app-api' as const;

export { buildApp, type AppDeps } from './app';
export { loadConfig, ConfigError, type AppConfig } from './config';
export { ApiError, parseWith, type ApiErrorBody } from './errors';
