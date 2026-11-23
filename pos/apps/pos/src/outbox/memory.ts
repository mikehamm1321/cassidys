import type { MenuDocument } from '@cassidys/contracts';
import type {
  LocalOrder,
  NewOutboxEntry,
  OutboxEntry,
  OutboxError,
  OutboxStore,
  ServerFault,
  RemovedReminder,
  TakenPayment,
} from './types';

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
  let taken: TakenPayment[] = [];
  let removed: RemovedReminder[] = [];

  const ordered = (): OutboxEntry[] => [...entries.values()].sort((a, b) => a.seq - b.seq);

  return {
    enqueue(entry: NewOutboxEntry, pending?: LocalOrder): Promise<OutboxEntry> {
      if (entries.has(entry.id)) return Promise.reject(new Error('Duplicate outbox entry'));
      if (pending && pending.id !== entry.orderId)
        return Promise.reject(new Error('Pending order does not match entry'));
      const saved = pending ? structuredClone(pending) : undefined;
      const copied = structuredClone(entry);
      seq += 1;
      const stored: OutboxEntry = { ...copied, seq, attempts: 0 };
      entries.set(stored.id, stored);
      if (saved) openOrder = saved;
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
    remove(
      id: string,
      replacement?: { order: LocalOrder; expectedRevision: number },
    ): Promise<void> {
      const saved = replacement ? structuredClone(replacement.order) : undefined;
      if (
        saved &&
        openOrder?.id === saved.id &&
        openOrder.nextExpectedRevision === replacement?.expectedRevision
      )
        openOrder = saved;
      entries.delete(id);
      return Promise.resolve();
    },
    recordAttempt(id: string, error?: OutboxError, fault?: ServerFault): Promise<void> {
      const entry = entries.get(id);
      if (entry !== undefined) {
        entry.attempts += 1;
        if (error !== undefined) entry.lastError = structuredClone(error);
        if (fault !== undefined) entry.serverFault = structuredClone(fault);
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
    noteTakenPayment(payment: TakenPayment): Promise<void> {
      taken = [...taken.filter((t) => t.orderId !== payment.orderId), structuredClone(payment)];
      return Promise.resolve();
    },
    removeTakenPayment(reminder: RemovedReminder): Promise<void> {
      taken = taken.filter((t) => t.orderId !== reminder.orderId);
      removed = [...removed.filter((r) => r.id !== reminder.id), structuredClone(reminder)];
      return Promise.resolve();
    },
    listRemovedReminders(): Promise<RemovedReminder[]> {
      return Promise.resolve(structuredClone(removed));
    },
    clearRemovedReminder(id: string): Promise<void> {
      removed = removed.filter((r) => r.id !== id);
      return Promise.resolve();
    },
    listTakenPayments(): Promise<TakenPayment[]> {
      return Promise.resolve(structuredClone(taken));
    },
    close(): void {
      // Nothing to release; the data lives as long as the closure does.
    },
  };
}
