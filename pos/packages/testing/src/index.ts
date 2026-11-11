/** Test fakes (printer, clock, IDs, Stripe), builders and the rush simulator */
export const PACKAGE_NAME = '@cassidys/testing' as const;

export * from './clock/index';
export * from './ids/index';
export { ensureTestDatabase, testDatabaseBaseUrl, testDatabaseName } from './db/test-database';
export * from './menu/index';
