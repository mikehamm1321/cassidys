/** Online ordering service core (M8, ADR-0015): the only part of the system on the internet. */
export const PACKAGE_NAME = '@cassidys/ordering' as const;
export * from './app';
export * from './logging';
export * from './store';
export * from './ai/store';
export {
  AI_CLAIMED_COUNTS_MS,
  AI_CREATE_POLL_MS,
  AI_HOLD_POLL_MS,
  AI_KEY_FAILURES_PER_MINUTE,
  AI_MAX_HELD_PULLS,
  AI_ORPHAN_MARGIN_MS,
  AI_PULL_MAX,
  DEFAULT_AI_RELAY_SETTINGS,
  type AiRelaySettings,
} from './ai/routes';
export { aiRelayOrderId, menuChecksum } from './ai/support';
