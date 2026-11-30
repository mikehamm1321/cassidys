/** Shared business entities, state machines, events and money utilities (pure) */
export const PACKAGE_NAME = '@cassidys/domain' as const;

export * from './ports/index';

export * from './money/index';

export * from './orders/index';

export * from './staff/index';

export * from './time/index';
export * from './time/promised-time';
export * from './customers/phone';
export * from './customers/phone-display';
export * from './customers/caller-match';
export * from './customers/geocoding';
export * from './customers/address-suggest';
export * from './delivery/zones';
export * from './delivery/shapes';
export * from './reports/csv';
export * from './labor/rules';
export * from './labor/cost';
export * from './reports/profitplus';
export * from './reports/journal';
export * from './reports/daily-close';
export * from './monitoring/alerts';
export * from './delivery/route-suggest';
export * from './delivery/plan-dispatch';
export * from './labor/shift-plan';
export * from './reports/settlement';
export * from './ai/index';
export * from './loyalty/index';
export * from './labor/staffing-suggest';
export * from './messages/index';
export * from './reports/tips';
export * from './diagnostics/index';
export * from './support/index';
export * from './time/labor-hourly';
