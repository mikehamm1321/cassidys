/** Kysely types, SQL migrations, seed data and fixtures for the hub PostgreSQL */
export const PACKAGE_NAME = '@cassidys/database' as const;

export { createDb, assertDevDatabase, ping, type Db, type DbOptions } from './db';
export {
  migrateToLatest,
  migrationStatus,
  pendingMigrations,
  resetAndMigrate,
  createMigrator,
  type MigrationReport,
} from './migrate';
export type * from './schema';
export * from './outbox/index';
export * from './menu/index';
export * from './orders/index';
export * from './staff/index';
export { AiOrderRequestStore, type AiOrderRequestRow } from './integrations/ai-orders';
export {
  IntegrationKeyStore,
  INTEGRATION_KEY_PREFIX,
  type IntegrationKeyRow,
} from './integrations/keys';
export * from './production/print-jobs';
export * from './production/manager';
export * from './production/kitchen';
export * from './production/health';
export * from './customers/store';
export * from './customers/geocode-cache';
export * from './customers/order-history';
export * from './customers/caller-id';
export * from './customers/privacy';
export * from './staff/setup';
export * from './production/hardware-config';
export * from './production/recipe-portions';
export * from './production/ingredient-list';
export * from './delivery/driver-shifts';
export * from './delivery/dispatch';
export * from './delivery/dispatch-queries';
export * from './delivery/dispatch-plans';
export { ProductionRoutingError } from './production/routing';
export * from './accounting/ledger';
export * from './accounting/cash';
export * from './accounting/confirmed-card';
export * from './accounting/checkout-gateway';
export {
  CardRefundStore,
  CardRefundError,
  type RefundAuthority,
  type RefundClaim,
} from './accounting/card-refunds';
export { CardRefundGateway, type RefundStep } from './accounting/card-refund-gateway';
export { PaymentAttemptStore, PaymentAttemptError } from './accounting/payment-attempts';
export { CheckoutRecoveryError } from './accounting/checkout-recovery';
export * from './reports/sales';
export * from './staff/time-clock';
export * from './staff/pay-rates';
export * from './reports/profitplus';
export * from './reports/journal';
export * from './restore/after-restore';
export * from './monitoring/checks';
/** Raw SQL for callers that hold a Db (tests and scripts); kysely stays this package's dependency. */
export { sql } from 'kysely';
export * from './accounting/tender';
export * from './accounting/tender-correction';
export * from './accounting/tender-correction-list';
export * from './register/drawer';
export * from './reports/daily-close';
export * from './reports/business-day';
export * from './accounting/tender-refund';
/** ADR-0019: why an order cannot be paid with customer credit (TenderStore.recordCustomerCredit). */
export { CreditPaymentError } from './customers/credit-payments';
export * from './staff/shift-plan';
export * from './reports/settlements';
export * from './integrations/ai-transcripts';
export * from './customers/loyalty';
export * from './customers/credits';
export * from './reports/staffing-history';
export * from './store-settings';
export * from './messages/index';
export * from './reports/tips';
export * from './reports/trend';
export * from './reports/operations';
export * from './reports/service';
export * from './reports/customers';
export * from './reports/summary';
export * from './reports/delivery';
export * from './reports/exceptions';
export * from './reports/labor-detail';
export * from './reports/usage';
export * from './reports/overview';
export * from './reports/drill';
export * from './reports/hourly';
export * from './reports/till';
export * from './audit/search';
export * from './audit/payment-reminders';
export * from './support/index';
