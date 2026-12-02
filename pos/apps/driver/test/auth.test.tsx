import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { App } from '../src/App';
import * as api from '../src/api';
vi.mock('../src/api', async (original) => ({
  ...(await original<typeof api>()),
  request: vi.fn(),
}));
vi.mock('../src/MyRun', () => ({ MyRun: () => <p>Assigned stops</p> }));
vi.mock('../src/MyCash', () => ({ MyCash: () => <h2>Cash workspace</h2> }));
const session: api.Session = {
  sessionId: 's1',
  deviceId: 'd1',
  locationId: 'l1',
  employee: { id: 'e1', displayName: 'Driver' },
  permissions: ['DELIVERY_DISPATCH'],
  idleTimeoutSeconds: 60,
};
beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
});
it('gives cash staff direct run/cash navigation and clears both workspaces when locked', async () => {
  localStorage.setItem(api.DEVICE, 'synthetic-device');
  sessionStorage.setItem(api.STAFF, 'synthetic-staff');
  vi.mocked(api.request).mockResolvedValue({
    ...session,
    permissions: ['DELIVERY_DISPATCH', 'CASH_COLLECT'],
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'My cash' }));
  expect(screen.getByRole('heading', { name: 'Cash workspace' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'My run' }));
  expect(screen.queryByRole('heading', { name: 'Cash workspace' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Lock' }));
  expect(screen.queryByText('Cash workspace')).toBeNull();
  expect(screen.queryByText('Assigned stops')).toBeNull();
});
it('hides private stops when local token removal fails during lock', async () => {
  localStorage.setItem(api.DEVICE, 'synthetic-device');
  sessionStorage.setItem(api.STAFF, 'synthetic-staff');
  vi.mocked(api.request).mockResolvedValue(session);
  render(<App />);
  await screen.findByText('Assigned stops');
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
    throw new Error('storage unavailable');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Lock' }));
  expect(screen.queryByText('Assigned stops')).toBeNull();
  expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
});
const digits = (pin: string) => {
  for (const value of pin) fireEvent.click(screen.getByRole('button', { name: value }));
};
it('pairs a dispatch device, signs in, locks and retains no PIN', async () => {
  vi.mocked(api.request)
    .mockResolvedValueOnce({ deviceToken: 'synthetic-device' }) // secret-scan: allow — fake fixture credential
    .mockResolvedValueOnce({ token: 'synthetic-staff' }) // secret-scan: allow — fake fixture credential
    .mockResolvedValueOnce(session)
    .mockResolvedValueOnce(undefined);
  render(<App />);
  digits('123456');
  fireEvent.click(screen.getByRole('button', { name: 'Pair device' }));
  await screen.findByRole('heading', { name: 'Sign in' });
  expect(api.request).toHaveBeenCalledWith('POST', '/v1/devices/register', {
    pairingCode: '123456',
    name: 'Driver app',
    kind: 'DISPATCH',
  });
  digits('6789');
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByText('Assigned stops');
  expect(JSON.stringify(localStorage)).not.toContain('6789');
  expect(JSON.stringify(sessionStorage)).not.toContain('6789');
  fireEvent.click(screen.getByRole('button', { name: 'Lock' }));
  await screen.findByRole('heading', { name: 'Sign in' });
  expect(sessionStorage.getItem(api.STAFF)).toBeNull();
  expect(localStorage.getItem(api.DEVICE)).toBe('synthetic-device');
});
it('restores only permitted staff and locks on a denial signal', async () => {
  localStorage.setItem(api.DEVICE, 'synthetic-device');
  sessionStorage.setItem(api.STAFF, 'synthetic-staff');
  vi.mocked(api.request).mockResolvedValue({ ...session, permissions: [] });
  render(<App />);
  await screen.findByText('Driver access is required. Ask a manager.');
  expect(screen.queryByText('Assigned stops')).toBeNull();
  act(() => {
    window.dispatchEvent(new Event(api.SIGNED_OUT));
  });
  expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
});
it('uses the hub idle deadline and hides stops when it expires', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    localStorage.setItem(api.DEVICE, 'synthetic-device');
    sessionStorage.setItem(api.STAFF, 'synthetic-staff');
    vi.mocked(api.request).mockResolvedValue(session);
    await act(async () => {
      render(<App />);
      await Promise.resolve();
    });
    await act(() => vi.advanceTimersByTimeAsync(45000));
    fireEvent.pointerDown(window);
    await act(() => vi.advanceTimersByTimeAsync(45000));
    expect(screen.getByText('Assigned stops')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(16000));
    expect(screen.queryByText('Assigned stops')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

// The home launcher opens a screen with a one-time pairing code after the #.
it('pairs by itself from the code in the address and shows sign-in', async () => {
  vi.mocked(api.request).mockResolvedValueOnce({ deviceToken: 'synthetic-device' }); // secret-scan: allow — fake fixture credential
  window.location.hash = '#pair=123456';
  try {
    render(<App />);
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(api.request).toHaveBeenCalledTimes(1);
    expect(api.request).toHaveBeenCalledWith('POST', '/v1/devices/register', {
      pairingCode: '123456',
      name: 'Driver app',
      kind: 'DISPATCH',
    });
    expect(localStorage.getItem(api.DEVICE)).toBe('synthetic-device');
    expect(window.location.hash).toBe('');
  } finally {
    window.location.hash = '';
  }
});
it('ignores the code in the address when already paired', async () => {
  localStorage.setItem(api.DEVICE, 'synthetic-device');
  window.location.hash = '#pair=123456';
  try {
    render(<App />);
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(api.request).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  } finally {
    window.location.hash = '';
  }
});
