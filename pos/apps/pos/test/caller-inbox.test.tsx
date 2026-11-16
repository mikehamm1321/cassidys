import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { IncomingCall, IncomingCallDetails } from '@cassidys/contracts';
import { CallerInbox } from '../src/customers/CallerInbox';
import { getIncomingCall, recentCalls } from '../src/api/caller-id';
import { openCallsFeed } from '../src/api/realtime';
import { ApiError } from '../src/api/request';

vi.mock('../src/api/caller-id', () => ({ getIncomingCall: vi.fn(), recentCalls: vi.fn() }));
vi.mock('../src/api/realtime', () => ({ openCallsFeed: vi.fn() }));
const call: IncomingCall = {
  id: '11111111-1111-4111-8111-111111111111',
  locationId: '22222222-2222-4222-8222-222222222222',
  source: 'SIMULATOR',
  externalId: 'one',
  lineLabel: 'Line 1',
  occurredAt: new Date().toISOString(),
  receivedAt: new Date().toISOString(),
  caller: { kind: 'NUMBER', phone: '+18315550188' },
};
const details: IncomingCallDetails = {
  call,
  matches: {
    customers: [
      { id: '33333333-3333-4333-8333-333333333333', name: 'Housemate A', version: 1 },
      { id: '44444444-4444-4444-8444-444444444444', name: 'Housemate B', version: 2 },
    ],
    truncated: false,
  },
};
let feed: Parameters<typeof openCallsFeed>[0];
const close = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(recentCalls).mockResolvedValue({ calls: [call], truncated: false });
  vi.mocked(getIncomingCall).mockResolvedValue(details);
  vi.mocked(openCallsFeed).mockImplementation((options) => {
    feed = options;
    return { close };
  });
});
afterEach(() => vi.useRealTimers());
it('announces without opening a dialog and requires explicit shared-number review', async () => {
  const onChoose = vi.fn();
  render(<CallerInbox locationId={call.locationId} onChoose={onChoose} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Incoming calls (1)' }));
  fireEvent.click(screen.getByRole('button', { name: /Line 1.*\(831\) 555-0188/ }));
  expect(onChoose).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: 'Review Housemate B' }));
  expect(onChoose).toHaveBeenCalledExactlyOnceWith({
    customerId: details.matches.customers[1]?.id,
    phone: '+18315550188',
  });
});
it('recovers on reconnect and discards late older fetches', async () => {
  render(<CallerInbox locationId={call.locationId} />);
  await screen.findByRole('button', { name: 'Incoming calls (1)' });
  expect(screen.queryByRole('dialog')).toBeNull();
  let resolve!: (value: Awaited<ReturnType<typeof recentCalls>>) => void;
  vi.mocked(recentCalls).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  act(() => {
    feed.onRefresh();
  });
  vi.mocked(recentCalls).mockResolvedValueOnce({ calls: [], truncated: false });
  act(() => {
    feed.onRefresh();
  });
  await screen.findByRole('button', { name: 'Incoming calls (0)' });
  await act(async () => {
    resolve({ calls: [call], truncated: false });
    await Promise.resolve();
  });
  expect(screen.getByRole('button', { name: 'Incoming calls (0)' })).toBeTruthy();
});
it('shows withheld and unknown callers, with no invented customer or automatic attachment', async () => {
  vi.mocked(getIncomingCall).mockResolvedValue({
    call: { ...call, caller: { kind: 'WITHHELD' } },
    matches: { customers: [], truncated: false },
  });
  render(<CallerInbox locationId={call.locationId} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Incoming calls (1)' }));
  fireEvent.click(screen.getByRole('button', { name: /Line 1.*\(831\) 555-0188/ }));
  await screen.findByText('Number withheld');
  expect(screen.queryByRole('button', { name: 'Find or create customer' })).toBeNull();
  expect(screen.getByText(/Open an order to attach/)).toBeTruthy();
});
it('clears private data on read failure, and closes the feed on sign-out/unmount', async () => {
  const view = render(<CallerInbox locationId={call.locationId} />);
  await screen.findByRole('button', { name: 'Incoming calls (1)' });
  vi.mocked(recentCalls).mockRejectedValueOnce(new Error('No longer authorized'));
  act(() => {
    feed.onRefresh();
  });
  await screen.findByRole('button', { name: 'Incoming calls unavailable' });
  expect(screen.queryByText('+18315550188')).toBeNull();
  expect(screen.queryByText(/555-0188/)).toBeNull();
  view.unmount();
  expect(close).toHaveBeenCalledOnce();
});
it('expires old notices without background REST calls', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(call.occurredAt));
  render(<CallerInbox locationId={call.locationId} />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.getByRole('button', { name: 'Incoming calls (1)' })).toBeTruthy();
  const requests = vi.mocked(recentCalls).mock.calls.length;
  act(() => {
    vi.advanceTimersByTime(300_001);
  });
  expect(screen.getByRole('button', { name: 'Incoming calls (0)' })).toBeTruthy();
  expect(recentCalls).toHaveBeenCalledTimes(requests);
});
it('purges a late authorization denial even after the detail dialog was closed', async () => {
  render(<CallerInbox locationId={call.locationId} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Incoming calls (1)' }));
  let reject!: (error: unknown) => void;
  vi.mocked(getIncomingCall).mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  fireEvent.click(screen.getByRole('button', { name: /Line 1.*\(831\) 555-0188/ }));
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  await act(async () => {
    reject(new ApiError(403, 'PERMISSION_DENIED', 'Customer access denied'));
    await Promise.resolve();
  });
  expect(screen.getByRole('button', { name: 'Incoming calls unavailable' })).toBeTruthy();
  expect(screen.queryByText(/555-0188/)).toBeNull();
});
it('purges phone data after denied detail reads and ignores an older pending list response', async () => {
  render(<CallerInbox locationId={call.locationId} />);
  const button = await screen.findByRole('button', { name: 'Incoming calls (1)' });
  let resolve!: (value: Awaited<ReturnType<typeof recentCalls>>) => void;
  vi.mocked(recentCalls).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  fireEvent.click(button);
  vi.mocked(getIncomingCall).mockRejectedValueOnce(new Error('Customer access denied'));
  fireEvent.click(screen.getByRole('button', { name: /Line 1.*\(831\) 555-0188/ }));
  await screen.findByRole('button', { name: 'Incoming calls unavailable' });
  expect(screen.queryByText('+18315550188')).toBeNull();
  expect(screen.queryByText(/555-0188/)).toBeNull();
  await act(async () => {
    resolve({ calls: [call], truncated: false });
    await Promise.resolve();
  });
  expect(screen.queryByRole('button', { name: /Line 1.*\(831\) 555-0188/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Incoming calls unavailable' })).toBeTruthy();
});
it('takes no room on the order screen until a call comes in (POS_LAYOUT)', async () => {
  vi.mocked(recentCalls).mockResolvedValue({ calls: [], truncated: false });
  const view = render(<CallerInbox locationId={call.locationId} quietWhenEmpty />);
  await act(() => Promise.resolve());
  expect(screen.queryByRole('button', { name: /Incoming calls/ })).toBeNull();
  // A call arrives: the bar appears with it.
  vi.mocked(recentCalls).mockResolvedValue({ calls: [call], truncated: false });
  view.unmount();
  render(<CallerInbox locationId={call.locationId} quietWhenEmpty />);
  expect(await screen.findByRole('button', { name: 'Incoming calls (1)' })).toBeTruthy();
});
