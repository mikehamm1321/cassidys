import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  DEFAULT_TOAST_DURATION_MS,
  ToastCard,
  ToastProvider,
  useToast,
  type ToastApi,
  type ToastProviderProps,
} from '../src/toast/Toast';

function Capture({ onReady }: { onReady: (api: ToastApi) => void }) {
  const api = useToast();
  useEffect(() => {
    onReady(api);
  }, [api, onReady]);
  return null;
}

function mount(props: Omit<ToastProviderProps, 'children'> = {}): ToastApi {
  const captured: { api: ToastApi | null } = { api: null };
  render(
    <ToastProvider {...props}>
      <Capture
        onReady={(value) => {
          captured.api = value;
        }}
      />
    </ToastProvider>,
  );
  if (captured.api === null) throw new Error('toast api not captured');
  return captured.api;
}

const titles = () =>
  screen.getAllByRole('status').map((el) => el.querySelector('.ui-toast-title')?.textContent);

const advance = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ToastProvider / useToast', () => {
  it('throws a clear error outside the provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<Capture onReady={() => undefined} />)).toThrow(/inside <ToastProvider>/);
    spy.mockRestore();
  });

  it('shows an info toast as a status and auto-dismisses it', () => {
    const api = mount();
    act(() => {
      api.show({ title: 'Order sent' });
    });
    const toast = screen.getByRole('status');
    expect(toast.textContent).toContain('Order sent');
    expect(toast.className).toContain('ui-toast-info');
    advance(DEFAULT_TOAST_DURATION_MS.info - 1);
    expect(screen.queryByRole('status')).not.toBeNull();
    advance(1);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('keeps errors until dismissed, announces them as alerts and offers the action', () => {
    const api = mount();
    const onPress = vi.fn();
    act(() => {
      api.show({
        kind: 'error',
        title: 'Kitchen printer offline — ticket queued.',
        message: 'Reroute to the Counter printer?',
        action: { label: 'Reroute', onPress },
      });
    });
    const toast = screen.getByRole('alert');
    expect(toast.className).toContain('ui-toast-error');
    advance(60_000);
    expect(screen.queryByRole('alert')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reroute' }));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the toast when the action says dismissOnPress: false', () => {
    const api = mount();
    act(() => {
      api.show({
        kind: 'warning',
        title: 'Card reader reconnecting',
        action: { label: 'Details', onPress: () => undefined, dismissOnPress: false },
      });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.queryByRole('alert')).not.toBeNull();
  });

  it('dismisses from the close button and from the api', () => {
    const api = mount();
    let id = '';
    act(() => {
      api.show({ kind: 'success', title: 'Saved' });
      id = api.show({ kind: 'success', title: 'Printed' });
    });
    expect(screen.getAllByRole('status')).toHaveLength(2);
    const dismiss = screen
      .getAllByRole('button', { name: 'Dismiss' })
      .find((button) => button.closest('.ui-toast')?.textContent.includes('Saved'));
    if (dismiss === undefined) throw new Error('no Dismiss button on the Saved toast');
    expect(dismiss.className).toContain('ui-target');
    fireEvent.click(dismiss);
    expect(titles()).toEqual(['Done: Printed']);
    act(() => {
      api.dismiss(id);
    });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('pauses the timer while touched or focused and resumes after', () => {
    const api = mount();
    act(() => {
      api.show({ title: 'Hold me', durationMs: 1000 });
    });
    const toast = screen.getByRole('status');
    fireEvent.pointerDown(toast);
    advance(5000);
    expect(screen.queryByRole('status')).not.toBeNull();
    fireEvent.pointerOut(toast);
    advance(999);
    expect(screen.queryByRole('status')).not.toBeNull();
    advance(1);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('caps the stack at max, dropping the oldest, and replaces by id', () => {
    const api = mount({ max: 2 });
    act(() => {
      api.show({ title: 'one', id: 'a' });
      api.show({ title: 'two', id: 'b' });
      api.show({ title: 'three', id: 'c' });
    });
    expect(titles()).toEqual(['Info: two', 'Info: three']);
    act(() => {
      api.show({ title: 'three again', id: 'c' });
    });
    expect(screen.getAllByRole('status')).toHaveLength(2);
    expect(screen.getByText('three again')).toBeDefined();
    act(() => {
      api.dismissAll();
    });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('places the stack in the requested corner', () => {
    mount({ corner: 'bottom-left' });
    expect(screen.getByLabelText('Notifications').className).toContain('ui-toasts-bottom-left');
  });
});

describe('ToastCard', () => {
  it('renders a static card without a provider', () => {
    const onDismiss = vi.fn();
    render(
      <ToastCard
        toast={{ id: 'x', kind: 'warning', title: 'Low paper', durationMs: 0 }}
        onDismiss={onDismiss}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledWith('x');
  });
});
