import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import type { OrderSnapshot } from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { ApiError, fetchHubStatus, request } from '../src/api';
import { HEALTH_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from '../src/api/request';
import { useHubStatus } from '../src/shell/useHubStatus';
import { memoryOutbox } from '../src/outbox';
import type { OutboxStore } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { newTenderPress, useTenderPress } from '../src/order/finish/tenderPress';
import { PaySheet } from '../src/order/PaySheet';
import { PaymentRecordSheet } from '../src/order/PaymentRecordSheet';
import { DOWN, FakeHub, HANG, ORDER_ID, draftSnapshot, type FakeResponse } from './fake-hub';

/**
 * Job 1 (w84): a hub that takes the connection and never answers. Every call has a time
 * limit, and running out is the same "no answer" a refused connection is, so each existing
 * branch (queue the order, keep the same payment press) handles it unchanged.
 */

const SUBMIT = `/v1/orders/${ORDER_ID}/submit`;
const FIRE = `/v1/orders/${ORDER_ID}/fulfillment`;
const REVISE = `/v1/orders/${ORDER_ID}/revise`;
const TENDERS = '/v1/tenders';
const LIST = `/v1/orders/${ORDER_ID}/tenders`;
const snapshotAt = (revision: number) =>
  draftSnapshot({ type: 'PICKUP' }, revision) as unknown as OrderSnapshot;

/** Lets every pending promise (the fake hub's answers) settle, without moving the clock. */
const flush = () => act(() => vi.advanceTimersByTimeAsync(0));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe('every hub call has a time limit', () => {
  it('a command with no answer fails after 8 s as "cannot reach the hub", like a dead network', async () => {
    new FakeHub().on('POST', '/v1/anything', HANG).install();
    let settled: unknown = 'pending';
    void request('POST', '/v1/anything', { body: {} }).catch((error: unknown) => {
      settled = error;
    });
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeInstanceOf(ApiError);
    const error = settled as ApiError;
    expect([error.status, error.code, error.retryable]).toEqual([0, 'NETWORK', true]);
    expect(error.details).toMatchObject({ timedOut: true });
    // The fetch itself was stopped, not left running.
    const init = vi.mocked(fetch).mock.calls[0]?.[1];
    expect(init?.signal?.aborted).toBe(true);
  });

  it('a caller may set its own limit, and its own signal still reaches fetch unchanged', async () => {
    new FakeHub().on('GET', '/v1/slow', HANG).install();
    const own = new AbortController();
    let settled: unknown = 'pending';
    void request('GET', '/v1/slow', { timeoutMs: 2_000, signal: own.signal }).catch(
      (error: unknown) => {
        settled = error;
      },
    );
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect((settled as ApiError).code).toBe('NETWORK');
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.signal).toBe(own.signal);
  });

  it('a call that answers in time leaves no timer behind', async () => {
    new FakeHub().on('GET', '/v1/quick', { status: 200, body: { ok: true } }).install();
    await expect(request('GET', '/v1/quick')).resolves.toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the Hub light', () => {
  const probe = async (response: FakeResponse) => {
    new FakeHub().on('GET', '/v1/health', response).install();
    const result = fetchHubStatus();
    await vi.advanceTimersByTimeAsync(HEALTH_TIMEOUT_MS);
    return result;
  };

  it('a health check with no answer in 5 s is "down"', async () => {
    expect((await probe(HANG)).hub).toBe('down');
  });

  it('a 503 "degraded" (database down) or any body that does not say ok is a problem', async () => {
    expect((await probe({ status: 503, body: { status: 'degraded', database: 'down' } })).hub).toBe(
      'degraded',
    );
    expect((await probe({ status: 200, body: { status: 'degraded' } })).hub).toBe('degraded');
    expect((await probe({ status: 200, body: {} })).hub).toBe('degraded');
    expect((await probe({ status: 200, body: { status: 'ok' } })).hub).toBe('ok');
  });

  it('turns from green to its problem state when the hub stops answering', async () => {
    const hub = new FakeHub().on('GET', '/v1/health', { status: 200, body: { status: 'ok' } });
    hub.install();
    const { result } = renderHook(() => useHubStatus());
    await flush();
    expect(result.current.state).toBe('ok');
    hub.on('GET', '/v1/health', HANG);
    await act(() => vi.advanceTimersByTimeAsync(10_000 + HEALTH_TIMEOUT_MS - 1));
    expect(result.current.state).toBe('ok');
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.state).toBe('down');
  });
});

describe('an order sent to a hub that never answers is kept on this terminal', () => {
  const queuedAfter = async (response: FakeResponse) => {
    const store: OutboxStore = memoryOutbox();
    new FakeHub().on('POST', SUBMIT, response).on('POST', FIRE, response).install();
    const client = createOrderClient(store, () => new Date('2026-11-15T18:00:00Z'));
    const sending = client.send(localFromSnapshot(snapshotAt(3)));
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    const result = await sending;
    const entries = await store.list();
    const keys = vi
      .mocked(fetch)
      .mock.calls.map(([, init]) => new Headers(init?.headers).get('idempotency-key'));
    return { result, entries, keys };
  };

  it('after the limit the order is queued exactly as for a refused connection', async () => {
    const hung = await queuedAfter(HANG);
    vi.unstubAllGlobals();
    const refused = await queuedAfter(DOWN);
    expect(hung.result.queued).toBe(true);
    expect(hung.result.order).toEqual(refused.result.order);
    const shape = (e: (typeof hung.entries)[number]) => [e.kind, e.path, e.body];
    expect(hung.entries.map(shape)).toEqual(refused.entries.map(shape));
    // The submit that may have reached the hub waits with the key it was sent with.
    expect(hung.entries[0]?.idempotencyKey).toBe(hung.keys[0]);
  });

  it('a change with no answer is queued, and a new order is started on this terminal', async () => {
    const store = memoryOutbox();
    new FakeHub().on('POST', REVISE, HANG).on('POST', '/v1/orders', HANG).install();
    const client = createOrderClient(store);
    const applying = client.apply(localFromSnapshot(snapshotAt(1)), [
      {
        type: 'LineAdded',
        line: {
          lineId: 'l-1',
          itemId: 'breadsticks',
          variantId: 'regular',
          quantity: 1,
          modifiers: [],
        },
      },
    ]);
    const starting = client.start({ type: 'PICKUP' });
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect((await applying).kind).toBe('queued');
    expect((await starting).queued).toBe(1);
    expect((await store.list()).map((e) => e.kind)).toEqual(['revise', 'create']);
  });
});

describe('a payment record with no answer', () => {
  const press = newTenderPress({
    orderId: ORDER_ID,
    expectedRevision: 3,
    tender: 'CASH',
    amountCents: 2189,
    tenderedCents: 2189,
    dueCents: 2189,
  });

  it('is "unknown", and asking again sends the same press with the same Idempotency-Key', async () => {
    const hub = new FakeHub().on('POST', TENDERS, HANG);
    hub.install();
    const { result } = renderHook(() => useTenderPress());
    let first: Promise<unknown> = Promise.resolve();
    act(() => {
      first = result.current.record(press);
    });
    await act(() => vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS));
    expect(await first).toMatchObject({ kind: 'unknown' });
    hub.on('POST', TENDERS, {
      status: 201,
      body: { paymentId: 'p-1', orderId: ORDER_ID, orderRevision: 4, tender: 'CASH' },
    });
    let second: unknown;
    await act(async () => {
      second = await result.current.record(press);
    });
    expect(second).toMatchObject({ kind: 'recorded' });
    const calls = hub.callsTo('POST', TENDERS);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.headers['idempotency-key']).toBe(press.key);
    expect(calls[0]?.headers['idempotency-key']).toBe(press.key);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
  });

  it('on the payment sheet: no other payment can be chosen, Try again resends the same press', async () => {
    localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
    sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
    const hub = new FakeHub()
      .on('GET', LIST, { status: 200, body: { payments: [], dueCents: 2189, orderRevision: 3 } })
      .on('POST', TENDERS, HANG);
    hub.install();
    render(
      <ToastProvider>
        <PaySheet
          orderId={ORDER_ID}
          displayNumber={12}
          dueCents={2189}
          delivery={false}
          onPaid={vi.fn()}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );
    await flush();
    const sheet = screen.getByRole('dialog', { name: 'Payment · order #12' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Exact $21.89' }));
    await act(() => vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS));
    expect(within(sheet).getByText(/this payment may not be recorded yet/)).toBeTruthy();
    expect(within(sheet).getByRole<HTMLButtonElement>('button', { name: 'Credit' }).disabled).toBe(
      true,
    );
    fireEvent.click(within(sheet).getByRole('button', { name: 'Try again' }));
    await act(() => vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS));
    const calls = hub.callsTo('POST', TENDERS);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.headers['idempotency-key']).toBe(calls[0]?.headers['idempotency-key']);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
  });
});

describe('a refund record with no answer', () => {
  it('locks the refund and Try again sends the same request with the same key', async () => {
    localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
    sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
    const payment = {
      paymentId: 'p-1',
      tender: 'CASH',
      amountCents: 2189,
      recordedAt: '2026-11-11T19:12:00.000Z',
      recordedBy: 'Sam',
      undone: false,
      canUndo: false,
      refunds: [],
      refundedCents: 0,
      canRefund: true,
    };
    const hub = new FakeHub()
      .on('GET', LIST, { status: 200, body: { payments: [payment] } })
      .on('POST', '/v1/tenders/refund', HANG);
    hub.install();
    render(
      <ToastProvider>
        <PaymentRecordSheet
          orderId={ORDER_ID}
          revision={3}
          displayNumber={12}
          canRefund
          onChanged={vi.fn()}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );
    await flush();
    const sheet = screen.getByRole('dialog', { name: 'Payment record · order #12' });
    const button = (name: string | RegExp) =>
      within(sheet).getByRole<HTMLButtonElement>('button', { name });
    fireEvent.click(button('Record a refund'));
    for (const d of '500') fireEvent.click(button(d));
    fireEvent.click(button('Late'));
    fireEvent.click(button('Record refund $5.00'));
    await act(() => vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS));
    expect(within(sheet).getByText(/may not be recorded yet/)).toBeTruthy();
    expect(button('Quality').disabled).toBe(true);
    fireEvent.click(button('Try again'));
    await act(() => vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS));
    const [first, second] = hub.callsTo('POST', '/v1/tenders/refund');
    expect(second?.headers['idempotency-key']).toBe(first?.headers['idempotency-key']);
    expect(second?.body).toEqual(first?.body);
  });
});
