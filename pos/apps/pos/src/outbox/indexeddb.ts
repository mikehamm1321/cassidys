import type { MenuDocument } from '@cassidys/contracts';
import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from 'idb';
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
 * The outbox on a real terminal: IndexedDB, so the open cart and every
 * undelivered hub call survive a reload, a crash or a hub blip (local-first
 * skill; BLUEPRINT §5.2 "Hub down").
 *
 * Two object stores. `outbox` holds the queue, keyed by entry id with a unique
 * `seq` index for replay order and an `orderId` index for per-order removal.
 * `kv` holds four slots: the seq counter, the open order, the last menu and the payments
 * taken and not recorded (R-76; a new key in an existing store, so no version bump).
 * The counter lives in the same transaction as every insert, so seqs are
 * strictly increasing for the life of the database and never reused, even
 * after the entries that carried them were removed.
 */

const DB_VERSION = 1;

const SEQ_KEY = 'seq';
const OPEN_ORDER_KEY = 'openOrder';
const MENU_KEY = 'menu';
const TAKEN_KEY = 'takenPayments';
/** Q-93: removals the hub has still to be told of (another key in the same store). */
const REMOVED_KEY = 'removedReminders';

type KvRow =
  | { key: typeof SEQ_KEY; value: number }
  | { key: typeof OPEN_ORDER_KEY; value: LocalOrder }
  | { key: typeof MENU_KEY; value: MenuDocument }
  | { key: typeof TAKEN_KEY; value: TakenPayment[] }
  | { key: typeof REMOVED_KEY; value: RemovedReminder[] };

interface OutboxSchema extends DBSchema {
  outbox: {
    key: string;
    value: OutboxEntry;
    indexes: { seq: number; orderId: string };
  };
  kv: {
    key: KvRow['key'];
    value: KvRow;
  };
}

function upgrade(db: IDBPDatabase<OutboxSchema>): void {
  const outbox = db.createObjectStore('outbox', { keyPath: 'id' });
  outbox.createIndex('seq', 'seq', { unique: true });
  outbox.createIndex('orderId', 'orderId');
  db.createObjectStore('kv', { keyPath: 'key' });
}

export async function openOutbox(name = 'cassidys-pos'): Promise<OutboxStore> {
  const db = await openDB<OutboxSchema>(name, DB_VERSION, { upgrade });

  return {
    async enqueue(entry: NewOutboxEntry, pending?: LocalOrder): Promise<OutboxEntry> {
      if (pending && pending.id !== entry.orderId)
        throw new Error('Pending order does not match entry');
      const tx = db.transaction(['outbox', 'kv'], 'readwrite');
      const counter = await tx.objectStore('kv').get(SEQ_KEY);
      const seq = (counter?.key === SEQ_KEY ? counter.value : 0) + 1;
      const stored: OutboxEntry = { ...entry, seq, attempts: 0 };
      await Promise.all([
        tx.objectStore('kv').put({ key: SEQ_KEY, value: seq }),
        tx.objectStore('outbox').add(stored),
        ...(pending ? [tx.objectStore('kv').put({ key: OPEN_ORDER_KEY, value: pending })] : []),
        tx.done,
      ]);
      return stored;
    },
    list(): Promise<OutboxEntry[]> {
      return db.getAllFromIndex('outbox', 'seq');
    },
    count(): Promise<number> {
      return db.count('outbox');
    },
    get(id: string): Promise<OutboxEntry | undefined> {
      return db.get('outbox', id);
    },
    async remove(
      id: string,
      replacement?: { order: LocalOrder; expectedRevision: number },
    ): Promise<void> {
      if (!replacement) return db.delete('outbox', id);
      const tx = db.transaction(['outbox', 'kv'], 'readwrite');
      const row = await tx.objectStore('kv').get(OPEN_ORDER_KEY);
      if (
        row?.key === OPEN_ORDER_KEY &&
        row.value.id === replacement.order.id &&
        row.value.nextExpectedRevision === replacement.expectedRevision
      )
        await tx.objectStore('kv').put({ key: OPEN_ORDER_KEY, value: replacement.order });
      await tx.objectStore('outbox').delete(id);
      await tx.done;
    },
    async recordAttempt(id: string, error?: OutboxError, fault?: ServerFault): Promise<void> {
      const tx = db.transaction('outbox', 'readwrite');
      const entry = await tx.store.get(id);
      if (entry !== undefined) {
        entry.attempts += 1;
        if (error !== undefined) entry.lastError = error;
        // A new optional field on the stored entry: no schema change, no version bump.
        if (fault !== undefined) entry.serverFault = fault;
        await tx.store.put(entry);
      }
      await tx.done;
    },
    async removeOrder(orderId: string): Promise<number> {
      const tx = db.transaction('outbox', 'readwrite');
      const ids = await tx.store.index('orderId').getAllKeys(orderId);
      await Promise.all(ids.map((id) => tx.store.delete(id)));
      await tx.done;
      return ids.length;
    },
    async saveOpenOrder(order: LocalOrder | undefined): Promise<void> {
      if (order === undefined) await db.delete('kv', OPEN_ORDER_KEY);
      else await db.put('kv', { key: OPEN_ORDER_KEY, value: order });
    },
    async loadOpenOrder(): Promise<LocalOrder | undefined> {
      const row = await db.get('kv', OPEN_ORDER_KEY);
      return row?.key === OPEN_ORDER_KEY ? row.value : undefined;
    },
    async saveMenu(menu: MenuDocument): Promise<void> {
      await db.put('kv', { key: MENU_KEY, value: menu });
    },
    async loadMenu(): Promise<MenuDocument | undefined> {
      const row = await db.get('kv', MENU_KEY);
      return row?.key === MENU_KEY ? row.value : undefined;
    },
    // Read and write in one transaction: two notes at once cannot lose one another.
    async noteTakenPayment(payment: TakenPayment): Promise<void> {
      const tx = db.transaction('kv', 'readwrite');
      const row = await tx.store.get(TAKEN_KEY);
      const now = row?.key === TAKEN_KEY ? row.value : [];
      await tx.store.put({
        key: TAKEN_KEY,
        value: [...now.filter((t) => t.orderId !== payment.orderId), payment],
      });
      await tx.done;
    },
    // One transaction: the note is never gone without its removal being kept.
    async removeTakenPayment(reminder: RemovedReminder): Promise<void> {
      const tx = db.transaction('kv', 'readwrite');
      const notes = await tx.store.get(TAKEN_KEY);
      if (notes?.key === TAKEN_KEY)
        await tx.store.put({
          key: TAKEN_KEY,
          value: notes.value.filter((t) => t.orderId !== reminder.orderId),
        });
      const row = await tx.store.get(REMOVED_KEY);
      const now = row?.key === REMOVED_KEY ? row.value : [];
      await tx.store.put({
        key: REMOVED_KEY,
        value: [...now.filter((r) => r.id !== reminder.id), reminder],
      });
      await tx.done;
    },
    async listRemovedReminders(): Promise<RemovedReminder[]> {
      const row = await db.get('kv', REMOVED_KEY);
      return row?.key === REMOVED_KEY ? row.value : [];
    },
    async clearRemovedReminder(id: string): Promise<void> {
      const tx = db.transaction('kv', 'readwrite');
      const row = await tx.store.get(REMOVED_KEY);
      if (row?.key === REMOVED_KEY)
        await tx.store.put({ key: REMOVED_KEY, value: row.value.filter((r) => r.id !== id) });
      await tx.done;
    },
    async listTakenPayments(): Promise<TakenPayment[]> {
      const row = await db.get('kv', TAKEN_KEY);
      return row?.key === TAKEN_KEY ? row.value : [];
    },
    close(): void {
      db.close();
    },
  };
}

/** Wipes a whole outbox database (tests; never called by the app). */
export async function deleteOutbox(name: string): Promise<void> {
  await deleteDB(name);
}
