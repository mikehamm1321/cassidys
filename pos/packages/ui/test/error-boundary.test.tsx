import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ErrorBoundary } from '../src/error/ErrorBoundary';

let broken = true;
function Flaky() {
  if (broken) throw new Error('secret detail: order 42 of Jo at 12 Main St');
  return <p>Order screen</p>;
}

describe('ErrorBoundary', () => {
  beforeEach(() => {
    broken = true;
    // React logs the caught error; keep the test output readable.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('shows its children untouched while nothing fails', () => {
    broken = false;
    render(
      <ErrorBoundary screen="the order screen">
        <Flaky />
      </ErrorBoundary>,
    );
    expect(screen.getByText('Order screen')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('replaces a crashed screen with a plain message, never the error text', () => {
    render(
      <ErrorBoundary screen="the order screen" reassurance="The order you were taking is kept.">
        <Flaky />
      </ErrorBoundary>,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Something went wrong on the order screen');
    expect(alert.textContent).toContain('The order you were taking is kept.');
    expect(alert.textContent).not.toContain('secret detail');
    expect(alert.textContent).not.toContain('Main St');
  });

  it('reports the failure once, with the component stack', () => {
    const onError = vi.fn();
    render(
      <ErrorBoundary screen="the kitchen screen" onError={onError}>
        <Flaky />
      </ErrorBoundary>,
    );
    expect(onError).toHaveBeenCalledTimes(1);
    const [error, stack] = onError.mock.calls[0] as [Error, string];
    expect(error.message).toContain('secret detail');
    expect(stack).toContain('Flaky');
  });

  it('still shows the message when the reporter itself throws', () => {
    render(
      <ErrorBoundary
        screen="the order screen"
        onError={() => {
          throw new Error('reporter down');
        }}
      >
        <Flaky />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('Try again shows the screen again once the cause is gone', () => {
    render(
      <ErrorBoundary screen="the order screen">
        <Flaky />
      </ErrorBoundary>,
    );
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('Order screen')).toBeTruthy();
  });

  it('offers Try again once only: a second crash leaves Reload as the way out', () => {
    render(
      <ErrorBoundary screen="the order screen">
        <Flaky />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });

  it('says who to turn to: a manager by default, or what the screen gives', () => {
    const view = render(
      <ErrorBoundary screen="the order screen">
        <Flaky />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert').textContent).toContain('tell a manager');
    view.unmount();
    render(
      <ErrorBoundary screen="this page" help="If it keeps happening, please call the shop.">
        <Flaky />
      </ErrorBoundary>,
    );
    const text = screen.getByRole('alert').textContent;
    expect(text).toContain('please call the shop');
    expect(text).not.toContain('manager');
  });

  it('Reload asks for a page reload', () => {
    const onReload = vi.fn();
    render(
      <ErrorBoundary screen="the order screen" onReload={onReload}>
        <Flaky />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });
});
