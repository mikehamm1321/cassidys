import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { OrderSnapshot, PaymentReminderRemoved } from '@cassidys/contracts';
import type { StatusState } from '@cassidys/ui';
import { ApiError } from '../src/api';
import { memoryOutbox } from '../src/outbox';
import type { OutboxStore, TakenPayment } from '../src/outbox/types';
import { TAKEN_RECHECK_MS, useTakenPayments } from '../src/shell/useTakenPayments';

/**
 * R-76, the parts the independent review proved wrong in the first version: a note made
 * while the store was still being read was overwritten; every hub probe asked about every
 * note for ever; a failed save went unnoticed; and the hook removed notes by itself.
 */
const taken = (orderId: string, over: Partial<TakenPayment> = {}): TakenPayment => ({
  orderId,
  method: 'CASH',
  amountCents: 932,
  takenAt: '2026-11-24T02:42:00.000Z',
  takenBy: 'Dana',
  items: ['Bread Sticks'],
  ...over,
});
const snapshot = (id: string, paymentStatus: OrderSnapshot['paymentStatus']) =>
  ({ id, displayNumber: 7, fulfillmentStatus: 'READY', paymentStatus }) as OrderSnapshot;
const none: ReadonlySet<string> = new Set();

interface HookProps {
  probes: number;
  store: OutboxStore | undefined;
  hub?: StatusState;
}
type Tell = (report: PaymentReminderRemoved, key: string) => Promise<void>;

function mount(options: {
  store: OutboxStore | undefined;
  read: (orderId: string) => Promise<OrderSnapshot>;
  now?: () => number;
  onStoreError?: (what: 'save' | 'remove') => void;
  /** The hub being told of a removal (Q-93); it answers "written" unless a test says otherwise. */
  tell?: (report: PaymentReminderRemoved, key: string) => Promise<void>;
  hub?: StatusState;
}) {
  let made = 0;
  const tell = options.tell ?? (() => Promise.resolve());
  const newId = () => `removal-${String(++made)}`;
  const initial: HookProps = { probes: 0, store: options.store };
  return renderHook(
    (props: HookProps) =>
      useTakenPayments({
        store: props.store,
        sessionId: 's-1',
        hub: props.hub ?? options.hub ?? 'ok',
        probes: props.probes,
        waitingOrderIds: none,
        read: options.read,
        tell,
        newId,
        remover: { name: 'Sam', employeeId: '00000000-0000-7000-8000-0000000000e1' },
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.onStoreError === undefined ? {} : { onStoreError: options.onStoreError }),
      }),
    { initialProps: initial },
  );
}

describe('useTakenPayments (R-76)', () => {
  it('never removes a note itself, whatever the hub says about the order', async () => {
    const store = memoryOutbox();
    for (const id of ['paid', 'comped', 'gone']) await store.noteTakenPayment(taken(id));
    const read = vi.fn((id: string) =>
      id === 'gone'
        ? Promise.reject(new ApiError(404, 'ORDER_NOT_FOUND', 'No such order'))
        : Promise.resolve(snapshot(id, id === 'paid' ? 'PAID' : 'COMPED')),
    );
    const { result } = mount({ store, read });
    await waitFor(() => {
      expect(result.current.hubViews.get('paid')?.paymentStatus).toBe('PAID');
      expect(result.current.hubViews.get('comped')?.paymentStatus).toBe('COMPED');
      expect([...result.current.unknownOrderIds]).toEqual(['gone']);
    });
    expect(result.current.taken.map((t) => t.orderId)).toEqual(['paid', 'comped', 'gone']);
    expect((await store.listTakenPayments()).map((t) => t.orderId)).toEqual([
      'paid',
      'comped',
      'gone',
    ]);
  });

  it('asks about an order again only after a minute, however often the hub is probed', async () => {
    const store = memoryOutbox();
    await store.noteTakenPayment(taken('o-1'));
    let status: OrderSnapshot['paymentStatus'] = 'UNPAID';
    const read = vi.fn((id: string) => Promise.resolve(snapshot(id, status)));
    let clock = 1_000_000;
    const { result, rerender } = mount({ store, read, now: () => clock });
    await waitFor(() => {
      expect(result.current.hubViews.get('o-1')?.paymentStatus).toBe('UNPAID');
    });
    expect(read).toHaveBeenCalledTimes(1);
    // Paid on another terminal meanwhile. Five probes inside the minute: no new request.
    status = 'PAID';
    for (let probes = 1; probes <= 5; probes++) {
      clock += 10_000;
      rerender({ probes, store });
    }
    expect(read).toHaveBeenCalledTimes(1);
    // The minute is up: one more look, and the reminder's words follow the hub.
    clock += TAKEN_RECHECK_MS;
    rerender({ probes: 6, store });
    await waitFor(() => {
      expect(result.current.hubViews.get('o-1')?.paymentStatus).toBe('PAID');
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.current.taken).toHaveLength(1);
  });

  it('an answer that says nothing (the hub away) is asked again at the next probe', async () => {
    const store = memoryOutbox();
    await store.noteTakenPayment(taken('o-1'));
    let away = true;
    const read = vi.fn((id: string) =>
      away
        ? Promise.reject(new ApiError(0, 'HUB_UNREACHABLE', 'Hub away'))
        : Promise.resolve(snapshot(id, 'UNPAID')),
    );
    const { result, rerender } = mount({ store, read, now: () => 5_000 });
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    expect(result.current.unknownOrderIds.size).toBe(0);
    away = false;
    await act(async () => {
      await Promise.resolve();
    });
    rerender({ probes: 1, store });
    await waitFor(() => {
      expect(result.current.hubViews.get('o-1')?.paymentStatus).toBe('UNPAID');
    });
  });

  it('a note made while the store is still being read is kept when the stored ones arrive', async () => {
    const inner = memoryOutbox();
    await inner.noteTakenPayment(taken('stored'));
    let release: (() => void) | undefined;
    const slow: OutboxStore = {
      ...inner,
      // The read sees the store as it was when it began, and answers late.
      listTakenPayments: async () => {
        const asRead = await inner.listTakenPayments();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return asRead;
      },
    };
    const read = vi.fn((id: string) => Promise.resolve(snapshot(id, 'UNPAID')));
    const { result } = mount({ store: slow, read });
    await waitFor(() => {
      expect(release).toBeDefined();
    });
    act(() => {
      result.current.note(taken('fresh'));
    });
    expect(result.current.taken.map((t) => t.orderId)).toEqual(['fresh']);
    await act(async () => {
      release?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.taken.map((t) => t.orderId)).toEqual(['stored', 'fresh']);
    });
  });

  it('says so when a note cannot be saved, or there is no store to save it in', async () => {
    const inner = memoryOutbox();
    const broken: OutboxStore = {
      ...inner,
      noteTakenPayment: () => Promise.reject(new Error('disk full')),
      removeTakenPayment: () => Promise.reject(new Error('disk full')),
    };
    const onStoreError = vi.fn();
    const read = vi.fn((id: string) => Promise.resolve(snapshot(id, 'UNPAID')));
    const { result } = mount({ store: broken, read, onStoreError });
    act(() => {
      result.current.note(taken('o-1'));
    });
    await waitFor(() => {
      expect(onStoreError).toHaveBeenCalledWith('save');
    });
    // It is still on screen: the cashier can read it and write it down.
    expect(result.current.taken).toHaveLength(1);
    act(() => {
      result.current.remove('o-1');
    });
    await waitFor(() => {
      expect(onStoreError).toHaveBeenCalledWith('remove');
    });

    const nowhere = vi.fn();
    const without = mount({ store: undefined, read, onStoreError: nowhere });
    act(() => {
      without.result.current.note(taken('o-2'));
    });
    expect(nowhere).toHaveBeenCalledWith('save');
  });

  it('takes the hub`s word from an order the terminal just read, without another request', async () => {
    const store = memoryOutbox();
    await store.noteTakenPayment(taken('o-1'));
    const read = vi.fn((id: string) => Promise.resolve(snapshot(id, 'UNPAID')));
    const { result } = mount({ store, read, now: () => 9_000 });
    await waitFor(() => {
      expect(result.current.hubViews.get('o-1')?.paymentStatus).toBe('UNPAID');
    });
    act(() => {
      result.current.seen(snapshot('o-1', 'PAID'));
      // An order with no note is nobody's business here.
      result.current.seen(snapshot('other', 'PAID'));
    });
    expect(result.current.hubViews.get('o-1')?.paymentStatus).toBe('PAID');
    expect(result.current.hubViews.has('other')).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  // Q-93 (owner, 2026-11-23): a removal is told to the hub, which writes who and when.
  describe('a removed reminder is told to the hub (Q-93)', () => {
    const read = (id: string) => Promise.resolve(snapshot(id, 'UNPAID'));
    const AT = Date.parse('2026-11-24T03:05:00.000Z');

    it('tells the hub once: who removed it, when, and what the reminder said', async () => {
      const store = memoryOutbox();
      await store.noteTakenPayment(taken('o-1'));
      const tell = vi.fn<Tell>(() => Promise.resolve());
      const { result } = mount({ store, read, tell, now: () => AT });
      await waitFor(() => {
        expect(result.current.taken).toHaveLength(1);
      });
      act(() => {
        result.current.remove('o-1');
      });
      expect(result.current.taken).toEqual([]);
      await waitFor(() => {
        expect(tell).toHaveBeenCalledTimes(1);
      });
      // The reminder's own words and the remover; never the order's items.
      expect(tell).toHaveBeenCalledWith(
        {
          orderId: 'o-1',
          method: 'CASH',
          amountCents: 932,
          takenAt: '2026-11-24T02:42:00.000Z',
          takenBy: 'Dana',
          removedAt: '2026-11-24T03:05:00.000Z',
          removedBy: 'Sam',
          removedByEmployeeId: '00000000-0000-7000-8000-0000000000e1',
        },
        'removal-1',
      );
      // Written down: nothing is left to tell, here or in the store.
      await waitFor(() => {
        expect(result.current.untold).toEqual([]);
      });
      await waitFor(async () => {
        expect(await store.listRemovedReminders()).toEqual([]);
      });
      expect(await store.listTakenPayments()).toEqual([]);
    });

    it('removing a reminder that is not there tells the hub nothing', async () => {
      const store = memoryOutbox();
      const tell = vi.fn<Tell>(() => Promise.resolve());
      const { result } = mount({ store, read, tell });
      act(() => {
        result.current.remove('no-such-order');
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(tell).not.toHaveBeenCalled();
      expect(await store.listRemovedReminders()).toEqual([]);
    });

    it('with the hub away the removal is kept, through a reload, and told when the hub is back', async () => {
      const store = memoryOutbox();
      await store.noteTakenPayment(taken('o-1'));
      const tell = vi.fn<Tell>(() => Promise.resolve());
      const first = mount({ store, read, tell, hub: 'down', now: () => AT });
      await waitFor(() => {
        expect(first.result.current.taken).toHaveLength(1);
      });
      act(() => {
        first.result.current.remove('o-1');
      });
      await waitFor(async () => {
        expect((await store.listRemovedReminders()).map((r) => r.id)).toEqual(['removal-1']);
      });
      expect(tell).not.toHaveBeenCalled();
      expect(first.result.current.taken).toEqual([]);
      first.unmount();
      // The terminal is reloaded, the hub still away: the removal is read back, not shown as
      // a reminder again, and not told yet.
      const again = mount({ store, read, tell, hub: 'down' });
      await waitFor(() => {
        expect(again.result.current.untold.map((r) => r.id)).toEqual(['removal-1']);
      });
      expect(again.result.current.taken).toEqual([]);
      expect(tell).not.toHaveBeenCalled();
      // The hub answers again.
      again.rerender({ probes: 1, store, hub: 'ok' });
      await waitFor(() => {
        expect(tell).toHaveBeenCalledTimes(1);
      });
      expect(tell.mock.calls[0]?.[1]).toBe('removal-1');
      await waitFor(async () => {
        expect(await store.listRemovedReminders()).toEqual([]);
      });
    });

    it('a hub that did not answer is told at the next probe; one that refused, a minute later', async () => {
      const store = memoryOutbox();
      await store.noteTakenPayment(taken('o-1'));
      let at = AT;
      const answers: (() => Promise<void>)[] = [
        () => Promise.reject(new ApiError(0, 'NETWORK', 'The hub did not answer')),
        () => Promise.reject(new ApiError(400, 'VALIDATION_FAILED', 'Not a removal')),
      ];
      const tell = vi.fn<Tell>(() => (answers.shift() ?? (() => Promise.resolve()))());
      const { result, rerender } = mount({ store, read, tell, now: () => at });
      await waitFor(() => {
        expect(result.current.taken).toHaveLength(1);
      });
      act(() => {
        result.current.remove('o-1');
      });
      await waitFor(() => {
        expect(tell).toHaveBeenCalledTimes(1);
      });
      // No answer: nothing is known, so the next probe says it again.
      rerender({ probes: 1, store });
      await waitFor(() => {
        expect(tell).toHaveBeenCalledTimes(2);
      });
      // Refused: saying it again every few seconds changes nothing.
      for (let probe = 2; probe < 6; probe++) rerender({ probes: probe, store });
      await act(async () => {
        await Promise.resolve();
      });
      expect(tell).toHaveBeenCalledTimes(2);
      expect((await store.listRemovedReminders()).map((r) => r.id)).toEqual(['removal-1']);
      at += TAKEN_RECHECK_MS;
      rerender({ probes: 6, store });
      await waitFor(() => {
        expect(tell).toHaveBeenCalledTimes(3);
      });
      // Every time under the same key: the hub writes it once.
      expect(new Set(tell.mock.calls.map((call) => call[1]))).toEqual(new Set(['removal-1']));
      await waitFor(async () => {
        expect(await store.listRemovedReminders()).toEqual([]);
      });
    });
  });
});
