import type { MenuDocument } from '@cassidys/contracts';
import type { LocalOrder, NewOutboxEntry, OutboxEntry, OutboxError, OutboxStore } from './types';

/**
 * The outbox in plain memory: the same contract as the IndexedDB store, for
 * the shell's unit tests (which script `fetch` only) and for the shared store
 * suite that keeps the two implementations from drifting. Entries are copied
 * on the way in and out so callers cannot alias the store's state.
 */
export function memoryOutbox(): OutboxStore {
  const entries = new Map<string, OutboxEntry>();
  let seq = 0;
  let openOrder: LocalOrder | undefined;
  let menu: MenuDocument | undefined;

  const ordered = (): OutboxEntry[] => [...entries.values()].sort((a, b) => a.seq - b.seq);

  return {
    enqueue(entry: NewOutboxEntry): Promise<OutboxEntry> {
      seq += 1;
      const stored: OutboxEntry = { ...structuredClone(entry), seq, attempts: 0 };
      entries.set(stored.id, stored);
      return Promise.resolve(structuredClone(stored));
    },
    list(): Promise<OutboxEntry[]> {
      return Promise.resolve(ordered().map((entry) => structuredClone(entry)));
    },
    count(): Promise<number> {
      return Promise.resolve(entries.size);
    },
    get(id: string): Promise<OutboxEntry | undefined> {
      const entry = entries.get(id);
      return Promise.resolve(entry === undefined ? undefined : structuredClone(entry));
    },
    remove(id: string): Promise<void> {
      entries.delete(id);
      return Promise.resolve();
    },
    recordAttempt(id: string, error?: OutboxError): Promise<void> {
      const entry = entries.get(id);
      if (entry !== undefined) {
        entry.attempts += 1;
        if (error !== undefined) entry.lastError = structuredClone(error);
      }
      return Promise.resolve();
    },
    removeOrder(orderId: string): Promise<number> {
      let removed = 0;
      for (const [id, entry] of entries) {
        if (entry.orderId === orderId) {
          entries.delete(id);
          removed += 1;
        }
      }
      return Promise.resolve(removed);
    },
    saveOpenOrder(order: LocalOrder | undefined): Promise<void> {
      openOrder = order === undefined ? undefined : structuredClone(order);
      return Promise.resolve();
    },
    loadOpenOrder(): Promise<LocalOrder | undefined> {
      return Promise.resolve(openOrder === undefined ? undefined : structuredClone(openOrder));
    },
    saveMenu(next: MenuDocument): Promise<void> {
      menu = structuredClone(next);
      return Promise.resolve();
    },
    loadMenu(): Promise<MenuDocument | undefined> {
      return Promise.resolve(menu === undefined ? undefined : structuredClone(menu));
    },
    close(): void {
      // Nothing to release; the data lives as long as the closure does.
    },
  };
}
