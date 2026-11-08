import type { OutboxStore } from './types';

// A durable entry can be visible before its first request has answered. The
// background drainer must leave that entry (and later edits of its order) alone.
// This is deliberately in-memory: after a reload all persisted intents replay.
const active = new WeakMap<OutboxStore, Set<string>>();

export function holdInitialDelivery(store: OutboxStore, id: string): () => void {
  let entries = active.get(store);
  if (!entries) {
    entries = new Set();
    active.set(store, entries);
  }
  entries.add(id);
  return () => {
    entries.delete(id);
  };
}

export function hasInitialDelivery(store: OutboxStore, id: string): boolean {
  return active.get(store)?.has(id) === true;
}
