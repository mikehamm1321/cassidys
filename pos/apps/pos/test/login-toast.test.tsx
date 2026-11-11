import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { App } from '../src/App';
import { memoryOutbox } from '../src/outbox';
import { DEVICE_TOKEN, envelope, FakeHub, loginResponse } from './fake-hub';

const DEVICE_KEY = 'cassidys.pos.deviceToken';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().withAuth().withOrders();
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function tryPin(digits: string) {
  for (const digit of digits) fireEvent.click(screen.getByRole('button', { name: digit }));
  await act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return Promise.resolve();
  });
}

describe('sign-in failure toast', () => {
  it('is cleared by the next successful sign-in', async () => {
    let wrong = true;
    hub.on('POST', '/v1/auth/pin', () =>
      wrong ? envelope(401, 'INVALID_CREDENTIALS', 'Wrong PIN.') : loginResponse(),
    );
    hub.install();
    render(<App outbox={memoryOutbox()} />);
    await screen.findByRole('heading', { name: 'Sign in' });

    await tryPin('9999');
    expect(await screen.findByText('Sign-in failed')).toBeTruthy();

    wrong = false;
    await tryPin('1234');
    await screen.findByRole('heading', { name: 'Start a new order' });
    expect(screen.queryByText('Sign-in failed')).toBeNull();
  });
});
