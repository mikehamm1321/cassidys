import { expect, it } from 'vitest';
import { localFromSnapshot, reconcileOrder } from '../../src/sync/localOrder';
import type { OutboxEntry } from '../../src/outbox/types';
import type { OrderSnapshot } from '@cassidys/contracts';
import { draftSnapshot } from '../fake-hub';

const snapshot = () => draftSnapshot({ type: 'PICKUP' }) as unknown as OrderSnapshot;
const pending = (body: unknown): OutboxEntry => ({
  id: 'cmd',
  orderId: snapshot().id,
  kind: 'revise',
  path: '/v1/orders/id/revise',
  seq: 1,
  attempts: 0,
  body,
  idempotencyKey: 'key',
  createdAt: '2026-11-08T08:00:00Z',
});
it('clears a confirmed customer selection while preserving other edits still queued', () => {
  const before = { ...localFromSnapshot(snapshot()), customerSelectionPending: true, queued: 2 };
  const confirmed = {
    ...snapshot(),
    revision: 2,
    customer: { customerId: 'customer', customerVersion: 1, name: 'Confirmed', flags: [] },
  } satisfies OrderSnapshot;
  const next = reconcileOrder(before, confirmed, [pending({ events: [{ type: 'LineAdded' }] })]);
  expect(next.customerSelectionPending).toBe(false);
  expect(next.snapshot?.customer?.name).toBe('Confirmed');
  expect(next.queued).toBe(1);
  expect(next.nextExpectedRevision).toBe(3);
});
it('retains pending selection when an earlier cart change was confirmed, and clears all on final confirmation', () => {
  const before = { ...localFromSnapshot(snapshot()), customerSelectionPending: true, queued: 2 };
  const next = reconcileOrder(before, snapshot(), [
    pending({ events: [{ type: 'CustomerSelected', selection: null }] }),
  ]);
  expect(next.customerSelectionPending).toBe(true);
  const finished = reconcileOrder(next, { ...snapshot(), revision: 3, customer: null }, []);
  expect(finished.customerSelectionPending).toBeFalsy();
  expect(finished.queued).toBe(0);
  expect(finished.snapshot?.customer).toBeNull();
});

// Q-94: a customer typed while the hub was away rides with the order's queued changes.
it('keeps the typed name and phone on the local order while the change waits, and drops them once the hub has answered', () => {
  const before = localFromSnapshot(snapshot());
  const waiting = reconcileOrder(before, snapshot(), [
    pending({ events: [{ type: 'LineAdded' }] }),
    pending({ events: [{ type: 'CustomerTyped', name: 'Riley Example', phone: '8315550177' }] }),
  ]);
  expect(waiting.customerSelectionPending).toBe(true);
  expect(waiting.typedCustomer).toEqual({ name: 'Riley Example', phone: '8315550177' });
  const confirmed = {
    ...snapshot(),
    revision: 3,
    customer: { customerId: 'customer', customerVersion: 1, name: 'Riley Example', flags: [] },
  } satisfies OrderSnapshot;
  // The hub has taken the customer; a later cart change is still waiting.
  const partly = reconcileOrder(waiting, confirmed, [pending({ events: [{ type: 'LineAdded' }] })]);
  expect(partly.typedCustomer).toBeUndefined();
  expect(partly.customerSelectionPending).toBe(false);
  expect(partly.queued).toBe(1);
  const done = reconcileOrder(waiting, confirmed, []);
  expect(done.typedCustomer).toBeUndefined();
  expect(done.customerSelectionPending).toBeFalsy();
  expect(done.snapshot?.customer?.name).toBe('Riley Example');
});
it('the last word wins: a customer typed, then one chosen or removed, is no longer the typed one', () => {
  const next = reconcileOrder(localFromSnapshot(snapshot()), snapshot(), [
    pending({ events: [{ type: 'CustomerTyped', name: 'Riley Example', phone: '8315550177' }] }),
    pending({ events: [{ type: 'CustomerSelected', selection: null }] }),
  ]);
  expect(next.customerSelectionPending).toBe(true);
  expect(next.typedCustomer).toBeUndefined();
  const retyped = reconcileOrder(localFromSnapshot(snapshot()), snapshot(), [
    pending({ events: [{ type: 'CustomerTyped', name: 'Riley Example', phone: '8315550177' }] }),
    pending({ events: [{ type: 'CustomerTyped', name: 'Sam Second', phone: '8315550188' }] }),
  ]);
  expect(retyped.typedCustomer).toEqual({ name: 'Sam Second', phone: '8315550188' });
});
