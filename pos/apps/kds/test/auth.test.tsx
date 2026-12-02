import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { App } from '../src/App';
import * as api from '../src/api';
vi.mock('../src/api', async (original) => ({
  ...(await original<typeof api>()),
  request: vi.fn(),
}));
vi.mock('../src/KitchenBoard', () => ({ KitchenBoard: () => <div>Kitchen board</div> }));
const request = vi.mocked(api.request);
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
});
function digits(value: string) {
  for (const digit of value) fireEvent.click(screen.getByRole('button', { name: digit }));
}
it('pairs as KDS, signs in without storing the PIN and locks without losing pairing', async () => {
  request
    .mockResolvedValueOnce({ deviceToken: 'dev-device' }) // secret-scan: allow — fake credential
    .mockResolvedValueOnce({
      token: 'dev-staff', // secret-scan: allow — fake credential
      session: {
        employee: { id: 'e1', displayName: 'Cook' },
        permissions: ['KITCHEN_BUMP'],
        idleTimeoutSeconds: 120,
      },
    })
    .mockResolvedValueOnce({});
  render(<App />);
  digits('123456');
  fireEvent.click(screen.getByRole('button', { name: 'Pair display' }));
  await screen.findByRole('heading', { name: 'Sign in' });
  expect(request).toHaveBeenCalledWith('POST', '/v1/devices/register', {
    pairingCode: '123456',
    name: 'Kitchen display',
    kind: 'KDS',
  });
  digits('1234');
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByText('Kitchen board');
  expect(sessionStorage.getItem(api.STAFF)).toBe('dev-staff');
  fireEvent.click(screen.getByRole('button', { name: 'Lock' }));
  await screen.findByRole('heading', { name: 'Sign in' });
  expect(sessionStorage.getItem(api.STAFF)).toBeNull();
  expect(localStorage.getItem(api.DEVICE)).toBe('dev-device');
  expect(JSON.stringify(localStorage)).not.toContain('1234');
});
it('restores a session and returns to sign-in after 401 notification', async () => {
  localStorage.setItem(api.DEVICE, 'dev-device');
  sessionStorage.setItem(api.STAFF, 'dev-staff');
  request.mockResolvedValueOnce({
    employee: { id: 'e1', displayName: 'Cook' },
    permissions: [],
    idleTimeoutSeconds: 120,
  });
  render(<App />);
  await screen.findByText('Kitchen board');
  await act(() => window.dispatchEvent(new Event('kds-signed-out')));
  expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
});
it('locks on the hub-provided idle interval', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    localStorage.setItem(api.DEVICE, 'dev-device');
    sessionStorage.setItem(api.STAFF, 'dev-staff');
    request.mockResolvedValueOnce({
      employee: { id: 'e1', displayName: 'Cook' },
      permissions: [],
      idleTimeoutSeconds: 60,
    });
    await act(() => {
      render(<App />);
      return Promise.resolve();
    });
    await act(() => vi.advanceTimersByTime(45000));
    fireEvent.pointerDown(window);
    await act(() => vi.advanceTimersByTime(45000));
    expect(screen.getByText('Kitchen board')).toBeTruthy();
    await act(() => vi.advanceTimersByTime(20000));
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
    // A blank PIN pad on the wall reads as "no orders": the screen says why it locked and
    // how to keep it on.
    expect(screen.getByText(/signed out after no touch/)).toBeTruthy();
    expect(screen.getByText(/Sign in as a cook to keep this screen on/)).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

// The home launcher opens a screen with a one-time pairing code after the #.
it('pairs by itself from the code in the address and shows sign-in', async () => {
  request.mockResolvedValueOnce({ deviceToken: 'dev-device' }); // secret-scan: allow — fake credential
  window.location.hash = '#pair=123456';
  try {
    render(<App />);
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('POST', '/v1/devices/register', {
      pairingCode: '123456',
      name: 'Kitchen display',
      kind: 'KDS',
    });
    expect(localStorage.getItem(api.DEVICE)).toBe('dev-device');
    expect(window.location.hash).toBe('');
  } finally {
    window.location.hash = '';
  }
});
it('ignores the code when already paired, and shows the usual screen when it is refused', async () => {
  localStorage.setItem(api.DEVICE, 'dev-device');
  window.location.hash = '#pair=123456';
  try {
    const paired = render(<App />);
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(request).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
    paired.unmount();

    localStorage.clear();
    request.mockRejectedValueOnce(new Error('That pairing code is wrong, used or expired'));
    window.location.hash = '#pair=654321';
    render(<App />);
    await screen.findByText('That pairing code is wrong, used or expired');
    expect(screen.getByRole('heading', { name: 'Pair kitchen display' })).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(api.DEVICE)).toBeNull();
  } finally {
    window.location.hash = '';
  }
});
