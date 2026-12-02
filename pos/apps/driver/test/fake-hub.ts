import type { DispatchOrder, DispatchRunDetail } from '@cassidys/contracts';
import { HubError, SIGNED_OUT, STAFF } from '../src/api';
import type { SavedChange } from '../src/pending';

export const runId = '00000000-0000-4000-8000-000000000001';
export const orderIds = [
  '00000000-0000-4000-8000-0000000000a1',
  '00000000-0000-4000-8000-0000000000a2',
  '00000000-0000-4000-8000-0000000000a3',
] as const;
function order(index: number, paymentStatus: DispatchOrder['paymentStatus']): DispatchOrder {
  return {
    id: orderIds[index] ?? orderIds[0],
    revision: 2,
    displayNumber: 41 + index,
    businessDate: '2026-11-15',
    fulfillmentStatus: 'OUT_FOR_DELIVERY',
    paymentStatus,
    totalCents: [1899, 2450, 1200][index] ?? 0,
    promisedAt: null,
    lineCount: 1,
    note: null,
    customer: {
      name: `Synthetic Guest ${'ABC'[index] ?? ''}`,
      phone: { number: `+1831555010${String(index)}`, label: 'Mobile' },
      address: {
        label: 'Home',
        line1: `${String(index + 1)} Test Street`,
        line2: '',
        city: 'Test',
        region: 'CA',
        postalCode: '95076',
        country: 'US',
        instructions: '',
      },
    },
    zone: null,
    location: null,
  };
}
/** Three stops on the road; the second is part paid. Synthetic people and places only. */
export function threeStops(employeeId = 'driver'): DispatchRunDetail {
  return {
    run: {
      id: runId,
      locationId: 'location',
      shiftId: 'shift',
      employeeId,
      version: 1,
      status: 'DEPARTED',
      departedAt: '2026-11-15T01:00:00Z',
      returnedAt: null,
      stops: orderIds.map((orderId, index) => ({
        orderId,
        position: index + 1,
        deliveredAt: null,
      })),
    },
    orders: [order(0, 'UNPAID'), order(1, 'PARTIALLY_PAID'), order(2, 'PAID')],
  };
}

/**
 * A hub the tests can take out of reach. It checks a change the way the real one does
 * (packages/database/src/delivery/dispatch.ts): the run version must match, each change moves
 * it on by one, and a key it has already answered gets the same answer again.
 */
export function createFakeHub(initial: DispatchRunDetail | null) {
  const network = () =>
    new HubError(0, 'NETWORK', 'Cannot reach the hub. Reconnect and retry.', true);
  const hub = {
    run: initial && structuredClone(initial),
    reachable: true,
    /** The session ran out at the hub: answer 401 and sign the phone out, as request() does. */
    expired: false,
    /** What GET /v1/dispatch/mine answers instead of the run. */
    denial: undefined as HubError | undefined,
    /** A definite refusal for a change to this order. */
    refuse: new Map<string, HubError>(),
    /** Every change that reached the hub, in arrival order. */
    sent: [] as SavedChange[],
    answered: new Map<string, { runId: string; version: number }>(),
    mine() {
      if (!hub.reachable) return Promise.reject(network());
      if (hub.denial) return Promise.reject(hub.denial);
      return Promise.resolve({
        active: hub.run && structuredClone(hub.run),
        next: null,
        line: null,
      });
    },
    send(saved: SavedChange) {
      if (!hub.reachable) return Promise.reject(network());
      if (hub.expired) {
        sessionStorage.removeItem(STAFF);
        window.dispatchEvent(new Event(SIGNED_OUT));
        return Promise.reject(new HubError(401, 'UNAUTHENTICATED', 'Sign in again.'));
      }
      hub.sent.push(structuredClone(saved));
      const replay = hub.answered.get(saved.key);
      if (replay) return Promise.resolve(replay);
      const { command } = saved;
      const refusal = command.type === 'RETURN' ? undefined : hub.refuse.get(command.orderId);
      if (refusal) return Promise.reject(refusal);
      const run = hub.run;
      if (run?.run.id !== command.runId)
        return Promise.reject(new HubError(404, 'NOT_FOUND', 'Run not found.'));
      if (run.run.version !== command.expectedVersion)
        return Promise.reject(new HubError(409, 'CONFLICT', 'Run changed.'));
      if (command.type === 'RETURN') {
        if (run.run.stops.some((stop) => !stop.deliveredAt && !stop.resolution))
          return Promise.reject(new HubError(409, 'STOPS_OPEN', 'Stops are still open.'));
        hub.run = null;
      } else {
        const stop = run.run.stops.find((entry) => entry.orderId === command.orderId);
        const target = run.orders.find((entry) => entry.id === command.orderId);
        if (!stop || target?.revision !== command.expectedRevision)
          return Promise.reject(new HubError(409, 'ORDER_CHANGED', 'Order changed.'));
        if (command.type === 'DELIVER') stop.deliveredAt = '2026-11-15T01:30:00Z';
        else stop.failure = { reportedAt: '2026-11-15T01:30:00Z', reason: command.reason };
        target.revision++;
      }
      run.run.version++;
      const answer = { runId: command.runId, version: run.run.version };
      hub.answered.set(saved.key, answer);
      return Promise.resolve(answer);
    },
  };
  return hub;
}
export type FakeHub = ReturnType<typeof createFakeHub>;
