import type { MenuDocument } from '@cassidys/contracts';

/** The menu the hub last published, with what the storefront needs to show and price it. */
export interface StoredMenu {
  versionId: string;
  /** The hub's own counter: a higher number is a newer menu. */
  version: number;
  publishedAt: string;
  storeName: string;
  phone: string | null;
  /** IANA zone of the shop: store hours and price rules are in its local time. */
  timeZone: string;
  document: MenuDocument;
}

/** The last word from the hub: is the shop taking online orders, and when it said so. */
export interface StoredHeartbeat {
  at: Date;
  accepting: boolean;
}

/**
 * What the ordering service keeps (ADR-0015). Small on purpose: everything here can be
 * rebuilt from the hub. A PostgreSQL store replaces the in-memory one when the service is
 * hosted (M8-T01, Q-58).
 */
export interface OrderingStore {
  menu(): Promise<StoredMenu | undefined>;
  /** Answers false, and keeps what it has, when a newer menu is already stored. */
  saveMenu(menu: StoredMenu): Promise<boolean>;
  heartbeat(): Promise<StoredHeartbeat | undefined>;
  saveHeartbeat(beat: StoredHeartbeat): Promise<void>;
}

export function memoryOrderingStore(): OrderingStore {
  let menu: StoredMenu | undefined;
  let beat: StoredHeartbeat | undefined;
  return {
    menu: () => Promise.resolve(menu),
    saveMenu: (next) => {
      if (menu !== undefined && next.version < menu.version) return Promise.resolve(false);
      menu = next;
      return Promise.resolve(true);
    },
    heartbeat: () => Promise.resolve(beat),
    saveHeartbeat: (next) => {
      // A late, older heartbeat never overwrites a newer one.
      if (beat === undefined || next.at.getTime() >= beat.at.getTime()) beat = next;
      return Promise.resolve();
    },
  };
}
