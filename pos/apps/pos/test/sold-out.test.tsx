import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import { SoldOutSheet } from '../src/order/SoldOutSheet';
import { memoryOutbox } from '../src/outbox';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { draftSnapshot } from './fake-hub';

const menu = cassidysMenu('loc_hub');
const VERSION = '019a4b2c-0000-7000-8000-0000000000aa';

function answer(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status });
}
const ok = (itemId: string, available: boolean) =>
  answer(200, { itemId, available, menuVersionId: VERSION, version: 4, changed: true });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const row = (name: string) => screen.getByText(name).closest('li') as HTMLElement;

it('asks once, names the item, then marks it sold out through the hub', async () => {
  fetchMock.mockResolvedValue(ok('pizza_combination', false));
  render(<SoldOutSheet menu={menu} onClose={vi.fn()} />);
  // D-2 (owner, 2026-11-23): the button says what it does. "Sold out" on every row read as
  // every item being sold out.
  expect(screen.getByRole('button', { name: 'Mark Combination sold out' }).textContent).toBe(
    'Mark sold out',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Mark Combination sold out' }));
  expect(
    screen.getByText(
      'Mark Combination sold out? It stops being offered here, on the phone line and on the website.',
    ),
  ).toBeTruthy();
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Mark sold out' }));
  await waitFor(() => {
    expect(within(row('Combination')).getByText('Sold out', { selector: 'strong' })).toBeTruthy();
  });
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('/v1/menu/items/pizza_combination/availability');
  expect(init.method).toBe('POST');
  expect(JSON.parse(init.body as string)).toEqual({ available: false });
  expect((init.headers as Record<string, string>)['idempotency-key']).toBeTruthy();
  expect(within(row('Combination')).getByRole('button', { name: /back in stock/i })).toBeTruthy();
});

it('backing out of the question sends nothing', () => {
  render(<SoldOutSheet menu={menu} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Mark Combination sold out' }));
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  expect(fetchMock).not.toHaveBeenCalled();
});

it('brings a sold out item back with one tap', async () => {
  const soldOut = {
    ...menu,
    items: menu.items.map((i) => (i.id === 'pizza_combination' ? { ...i, available: false } : i)),
  };
  fetchMock.mockResolvedValue(ok('pizza_combination', true));
  render(<SoldOutSheet menu={soldOut} onClose={vi.fn()} />);
  expect(within(row('Combination')).getByText('Sold out', { selector: 'strong' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Put Combination back in stock' }));
  await waitFor(() => {
    expect(screen.getByText('Combination is back in stock.')).toBeTruthy();
  });
  expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string)).toEqual({
    available: true,
  });
  expect(within(row('Combination')).queryByText('Sold out', { selector: 'strong' })).toBeNull();
});

it('drops its remembered answer when the menu reloads', async () => {
  fetchMock.mockResolvedValue(ok('pizza_combination', false));
  const { rerender } = render(<SoldOutSheet menu={menu} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Mark Combination sold out' }));
  fireEvent.click(screen.getByRole('button', { name: 'Mark sold out' }));
  await screen.findByRole('button', { name: 'Put Combination back in stock' });
  // Another manager brought it back: the reloaded menu says available.
  rerender(<SoldOutSheet menu={{ ...menu }} onClose={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Mark Combination sold out' })).toBeTruthy();
  expect(within(row('Combination')).queryByText('Sold out', { selector: 'strong' })).toBeNull();
});

it('calls onChanged after a change, not after a no-op or a refusal', async () => {
  const onChanged = vi.fn();
  fetchMock.mockResolvedValueOnce(
    answer(200, {
      itemId: 'pizza_combination',
      available: false,
      menuVersionId: VERSION,
      version: 4,
      changed: false,
    }),
  );
  render(<SoldOutSheet menu={menu} onChanged={onChanged} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Mark Combination sold out' }));
  fireEvent.click(screen.getByRole('button', { name: 'Mark sold out' }));
  await screen.findByText(/is sold out/);
  expect(onChanged).not.toHaveBeenCalled();

  fetchMock.mockResolvedValueOnce(
    answer(403, { error: { code: 'FORBIDDEN', message: 'no', retryable: false } }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Put Combination back in stock' }));
  await screen.findByText(/owner or manager/);
  expect(onChanged).not.toHaveBeenCalled();

  fetchMock.mockResolvedValueOnce(ok('pizza_combination', true));
  fireEvent.click(screen.getByRole('button', { name: 'Put Combination back in stock' }));
  await screen.findByText('Combination is back in stock.');
  expect(onChanged).toHaveBeenCalledTimes(1);
});

async function refuse(response: Response | Error, text: RegExp) {
  if (response instanceof Error) fetchMock.mockRejectedValue(response);
  else fetchMock.mockResolvedValue(response);
  render(<SoldOutSheet menu={menu} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Mark Combination sold out' }));
  fireEvent.click(screen.getByRole('button', { name: 'Mark sold out' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toMatch(text);
  // Nothing changed on screen: still offered, still markable.
  expect(within(row('Combination')).queryByText('Sold out', { selector: 'strong' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Mark Combination sold out' })).toBeTruthy();
}

it('says so when the hub refuses for lack of the right', async () => {
  await refuse(
    answer(403, { error: { code: 'FORBIDDEN', message: 'no', retryable: false } }),
    /owner or manager/,
  );
});

it('says so when the item or the published menu is missing', async () => {
  await refuse(
    answer(404, { error: { code: 'ITEM_NOT_FOUND', message: 'x', retryable: false } }),
    /not on the published menu/,
  );
});

it('says so when no menu is published', async () => {
  await refuse(
    answer(409, { error: { code: 'MENU_NOT_PUBLISHED', message: 'x', retryable: false } }),
    /no published menu/,
  );
});

it('says so when the hub cannot be reached, and does not queue it', async () => {
  await refuse(new TypeError('down'), /Cannot reach the hub/);
  // One try only: the sheet never retries or queues it.
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('does not even try while the browser is offline', () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  render(<SoldOutSheet menu={menu} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Mark Combination sold out' }));
  fireEvent.click(screen.getByRole('button', { name: 'Mark sold out' }));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toMatch(/Cannot reach the hub/);
  vi.restoreAllMocks();
});

function renderEntry(canSetSoldOut: boolean) {
  const order = localFromSnapshot(
    draftSnapshot({ type: 'PICKUP' }) as unknown as Parameters<typeof localFromSnapshot>[0],
  );
  render(
    <ToastProvider>
      <OrderEntryScreen
        order={order}
        menu={menu}
        client={createOrderClient(memoryOutbox())}
        sp1
        canSetSoldOut={canSetSoldOut}
        onOrderChanged={vi.fn()}
        onSent={vi.fn()}
        onDone={vi.fn()}
        onDiscarded={vi.fn()}
      />
    </ToastProvider>,
  );
}

it('shows the 86 action only to staff who may use it', () => {
  renderEntry(false);
  expect(screen.queryByRole('button', { name: 'Sold out items (86)' })).toBeNull();
});

it('opens the sold out sheet from the order screen', () => {
  renderEntry(true);
  fireEvent.click(screen.getByRole('button', { name: 'Sold out items (86)' }));
  expect(screen.getByRole('dialog', { name: 'Sold out (86)' })).toBeTruthy();
});
