/**
 * The hub's outbox pump (wave 24) now lives beside the worker it drives, in
 * packages/database/src/outbox/pump.ts, so the worker service uses the same loop (wave 25).
 * Re-exported here unchanged for the hub's own imports and tests.
 */
export { OutboxPump, type OutboxPumpOptions, type PumpLogger } from '@cassidys/database';
