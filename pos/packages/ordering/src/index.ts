/** Online ordering service core (M8, ADR-0015): the only part of the system on the internet. */
export const PACKAGE_NAME = '@cassidys/ordering' as const;
export * from './app';
export * from './logging';
export * from './store';
