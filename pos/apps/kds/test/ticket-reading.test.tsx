import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { KitchenTicket } from '@cassidys/contracts';
import { Ticket } from '../src/Ticket';

/**
 * D-11 (interface review 2026-11; owner 2026-11-23): read from across a kitchen, the food
 * was smaller than the order number, and every ticket said "Scroll ticket for full
 * instructions", including one with a single line.
 */
interface Fs {
  readFileSync: (path: string, encoding: 'utf8') => string;
}
interface Url {
  fileURLToPath: (url: string) => string;
}
const fs = (await import('node:' + 'fs')) as Fs;
const url = (await import('node:' + 'url')) as Url;
const here = url.fileURLToPath(import.meta.url).replaceAll('\\', '/');
const css = fs.readFileSync(here.slice(0, here.lastIndexOf('/test/')) + '/src/kds.css', 'utf8');

const now = Date.parse('2026-11-23T20:00:00.000Z');
const ticket: KitchenTicket = {
  id: '00000000-0000-7000-8000-000000000002',
  orderId: '00000000-0000-7000-8000-000000000003',
  stationId: '00000000-0000-7000-8000-000000000001',
  revision: 2,
  version: 1,
  kind: 'ORIGINAL',
  status: 'QUEUED',
  firedAt: new Date(now - 60_000).toISOString(),
  promisedAt: null,
  completedAt: null,
  order: {
    displayNumber: 42,
    fulfillment: { type: 'PICKUP' },
    lines: [{ lineId: 'l1', quantity: 1, kitchen: { name: 'Bread Sticks', modifiers: [] } }],
    complimentary: [],
  },
  changes: [],
};
const show = () =>
  render(
    <Ticket
      ticket={ticket}
      now={now}
      selected={false}
      disabled={false}
      allowed
      select={() => undefined}
      action={() => undefined}
    />,
  );
/** What the browser would measure for the ticket's scrolling part. */
const measure = (scrollHeight: number, clientHeight: number) => {
  for (const [name, value] of [
    ['scrollHeight', scrollHeight],
    ['clientHeight', clientHeight],
  ] as const)
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('kds-details') ? value : 0;
      },
    });
};
const px = (rule: RegExp) => Number(rule.exec(css)?.[1] ?? Number.NaN);

afterEach(() => {
  cleanup();
  measure(0, 0);
});

it('the food is as large as the order number', () => {
  show();
  const food = screen.getByRole('heading', { name: '1 × Bread Sticks' });
  expect(food.classList.contains('kds-food')).toBe(true);
  const number = px(/\.kds-ticket h2\s*{[^}]*font-size:\s*(\d+)px/);
  const foodSize = px(/\.kds-ticket h3\.kds-food\s*{[^}]*font-size:\s*(\d+)px/);
  expect(number).toBeGreaterThan(0);
  expect(foodSize).toBeGreaterThanOrEqual(number);
});

it('says to scroll only on a ticket that does scroll', () => {
  measure(300, 300);
  show();
  expect(screen.queryByText('Scroll ticket for full instructions')).toBeNull();
  cleanup();
  measure(900, 300);
  show();
  expect(screen.getByText('Scroll ticket for full instructions')).toBeTruthy();
});
