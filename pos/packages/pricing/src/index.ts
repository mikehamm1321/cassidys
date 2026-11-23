/** Authoritative pricing engine: validates and prices a cart deterministically (pure) */
export const PACKAGE_NAME = '@cassidys/pricing' as const;

export { price } from './engine/price';
export { indexMenu, type MenuIndex } from './engine/menu-index';
export { validateCart, lineIdOf, type ResolvedLine } from './engine/validate';
export { ErrorCollector, similarNames } from './engine/errors';
export { buildAiMenu, type PublishedMenuMeta } from './ai-menu';
export { clarifyForAgent, type Clarification, type ClarifyTime } from './clarify';
export {
  storeMessage,
  storeStatus,
  type StoreLastOrder,
  type StoreMoment,
  type StoreStatus,
  type StoreStatusOptions,
} from './store-status';
export { isStoreOpen } from './engine/rules';
export { localParts, type LocalParts } from './engine/time';
export {
  lookupSpokenName,
  type SpokenNameLookup,
  type SpokenNameMatch,
  type SpokenNameScope,
} from './spoken-names';
export {
  lastOrderLimit,
  lastOrderMessage,
  pastLastOrder,
  refusesAfterLastOrder,
  refusesWhenClosed,
} from './engine/last-order';
