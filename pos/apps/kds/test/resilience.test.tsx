import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { KitchenQueue, KitchenTicket } from '@cassidys/contracts';
import { KitchenBoard } from '../src/KitchenBoard';
import { chimeAllowed, newTicketIds } from '../src/chime';
import * as api from '../src/api';

vi.mock('../src/api', async (original) => {
  const actual = await original<typeof api>();
  return { ...actual, request: vi.fn(), feed: vi.fn(() => ({ close: vi.fn() })) };
});
const request = vi.mocked(api.request);
const feed = vi.mocked(api.feed);
const station = '00000000-0000-7000-8000-000000000001';
const session: api.Session = {
  employee: { id: 'owner', displayName: 'Owner' },
  permissions: ['KITCHEN_BUMP'],
  idleTimeoutSeconds: 120,
};
const NOON = new Date('2030-03-10T18:42:10.000Z');
let queue: KitchenQueue;
let hubDown: boolean;

function makeTicket(n: number): KitchenTicket {
  return {
    id: `00000000-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`,
    orderId: `00000000-0000-7000-8000-0000000002${String(n).padStart(2, '0')}`,
    stationId: station,
    revision: 1,
    version: 1,
    kind: 'ORIGINAL',
    status: 'QUEUED',
    firedAt: NOON.toISOString(),
    promisedAt: null,
    completedAt: null,
    timeZone: 'UTC',
    order: {
      displayNumber: n,
      fulfillment: { type: 'DINE_IN', tableNumber: '4' },
      lines: [
        {
          lineId: `l${n}`,
          quantity: 1,
          kitchen: {
            name: 'Large pepperoni',
            modifiers: [{ label: 'Mushroom', portion: 'RIGHT', action: 'ADD' }],
          },
        },
      ],
      complimentary: [],
    },
    changes: [],
  };
}

// A fake Web Audio: counts the notes started.
let notes: number;
let pitches: number[];
let allowSound: boolean;
let contexts: number;
function installAudio() {
  notes = 0;
  pitches = [];
  contexts = 0;
  allowSound = true;
  class FakeContext {
    state = allowSound ? 'running' : 'suspended';
    currentTime = 0;
    destination = {};
    constructor() {
      contexts++;
    }
    resume() {
      if (allowSound) this.state = 'running';
      return Promise.resolve();
    }
    createGain() {
      return {
        gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
        connect: vi.fn(),
      };
    }
    createOscillator() {
      return {
        type: '',
        frequency: {
          setValueAtTime: (hz: number) => {
            pitches.push(hz);
          },
        },
        connect: vi.fn(),
        start: () => {
          notes++;
        },
        stop: vi.fn(),
      };
    }
  }
  Object.defineProperty(window, 'AudioContext', { value: FakeContext, configurable: true });
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'],
  });
  vi.setSystemTime(NOON);
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  installAudio();
  hubDown = false;
  queue = {
    station: { id: station, name: 'Pizza' },
    serverTime: NOON.toISOString(),
    truncated: false,
    tickets: [makeTicket(1)],
    allDay: [],
  };
  request.mockImplementation((method, path) => {
    if (hubDown) return Promise.reject(new api.HubError(0, 'NETWORK', 'Cannot reach the hub.'));
    if (path === '/v1/kitchen/stations') return Promise.resolve({ stations: [queue.station] });
    if (method === 'GET')
      return Promise.resolve({ ...structuredClone(queue), serverTime: new Date().toISOString() });
    return Promise.resolve({});
  });
});
afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(window, 'AudioContext');
});

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
async function open() {
  render(<KitchenBoard session={session} />);
  await settle();
}
const refresh = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await settle();
};

// Job 1: a frozen screen looks frozen.
it('shows a danger banner with the last good time when a refresh fails, and clears on recovery', async () => {
  await open();
  expect(screen.queryByText(/Not updating/)).toBeNull();
  hubDown = true;
  await settle(10000);
  const banner = screen.getByText(/^Not updating since/);
  expect(banner.textContent).toBe(
    'Not updating since 6:42:10 PM. Tickets may be missing. Check the hub.',
  );
  expect(banner.className).toContain('kds-stale-banner');
  expect(document.querySelector('.kds-tickets')?.className).toContain('kds-stale');
  // Still readable, and the retry keeps going.
  expect(screen.getByRole('heading', { name: 'Order #1' })).toBeTruthy();
  const callsBefore = request.mock.calls.length;
  await settle(10000);
  expect(request.mock.calls.length).toBeGreaterThan(callsBefore);
  hubDown = false;
  await settle(10000);
  expect(screen.queryByText(/Not updating/)).toBeNull();
  expect(document.querySelector('.kds-tickets')?.className).not.toContain('kds-stale');
});

it('checks at once when the live connection drops', async () => {
  await open();
  const status = feed.mock.calls[0]?.[2];
  if (!status) throw new Error('feed not started');
  act(() => {
    status(true);
  });
  await settle();
  hubDown = true;
  const before = request.mock.calls.length;
  act(() => {
    status(false);
  });
  await settle();
  expect(request.mock.calls.length).toBeGreaterThan(before);
  expect(screen.getByText(/Not updating since 6:42:10 PM/)).toBeTruthy();
});

// Job 3: the new-ticket sound.
it('plays two notes for a new ticket, and not on the first load', async () => {
  await open();
  expect(notes).toBe(0);
  queue.tickets.push(makeTicket(2));
  await settle(10000);
  expect(notes).toBe(2);
});

it('chimes at most once a second however many tickets arrive', async () => {
  await open();
  queue.tickets.push(makeTicket(2));
  await refresh();
  queue.tickets.push(makeTicket(3));
  await refresh();
  expect(notes).toBe(2);
  await settle(1000);
  queue.tickets.push(makeTicket(4));
  await refresh();
  expect(notes).toBe(4);
});

it('is silent when sound is off, and remembers the choice', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Sound: on' }));
  expect(screen.getByRole('button', { name: 'Sound: off' })).toBeTruthy();
  expect(localStorage.getItem('cassidys.kds.sound')).toBe('off');
  queue.tickets.push(makeTicket(2));
  await refresh();
  expect(notes).toBe(0);
});

it('starts with sound on unless it was turned off', async () => {
  localStorage.setItem('cassidys.kds.sound', 'off');
  await open();
  expect(screen.getByRole('button', { name: 'Sound: off' })).toBeTruthy();
  expect(screen.queryByText('Tap anywhere to turn on sound')).toBeNull();
});

it('asks for a touch until the browser allows sound', async () => {
  allowSound = false;
  await open();
  expect(screen.getByText('Tap anywhere to turn on sound')).toBeTruthy();
  allowSound = true;
  fireEvent.pointerDown(window);
  await settle();
  expect(screen.queryByText('Tap anywhere to turn on sound')).toBeNull();
  expect(contexts).toBe(1);
});

it('does not chime for finished tickets, ones recalled here, or ones already seen', () => {
  const seen = new Set(['a']);
  const tickets = [
    { id: 'a', status: 'QUEUED' },
    { id: 'b', status: 'DONE' },
    { id: 'c', status: 'QUEUED' },
    { id: 'd', status: 'IN_PROGRESS' },
  ];
  expect(newTicketIds(null, tickets, new Set())).toEqual([]);
  expect(newTicketIds(seen, tickets, new Set(['c']))).toEqual(['d']);
});

it('limits the chime to one a second', () => {
  const last = { at: null as number | null };
  expect(chimeAllowed(last, 5000)).toBe(true);
  expect(chimeAllowed(last, 5999)).toBe(false);
  expect(chimeAllowed(last, 6000)).toBe(true);
});

// The changed-ticket sound.
const changed = (n: number, patch: Partial<KitchenTicket> = {}): KitchenTicket => ({
  ...makeTicket(n),
  kind: 'MODIFIED',
  version: 2,
  ...patch,
});
const replace = (n: number, ticket: KitchenTicket) => {
  queue.tickets = queue.tickets.map((t) => (t.id === ticket.id ? ticket : t));
  return n;
};

it('plays three higher notes for a ticket changed after the kitchen had it', async () => {
  await open();
  replace(1, changed(1));
  await refresh();
  expect(notes).toBe(3);
  expect(pitches.every((hz) => hz > 880)).toBe(true);
});

it('plays the same three notes for a cancelled ticket', async () => {
  await open();
  replace(1, changed(1, { kind: 'CANCELLED', status: 'CANCELLED' }));
  await refresh();
  expect(notes).toBe(3);
  expect(pitches.every((hz) => hz > 880)).toBe(true);
});

it('is silent when a cook acknowledges a cancelled ticket', async () => {
  await open();
  replace(1, changed(1, { kind: 'CANCELLED', status: 'CANCELLED', acknowledgedAt: null }));
  await refresh();
  expect(notes).toBe(3);
  await settle(2000);
  replace(
    1,
    changed(1, {
      kind: 'CANCELLED',
      status: 'CANCELLED',
      version: 3,
      acknowledgedAt: NOON.toISOString(),
    }),
  );
  await refresh();
  expect(notes).toBe(3);
});

it('plays only the changed sound when a new ticket and a changed one arrive together', async () => {
  await open();
  replace(1, changed(1));
  queue.tickets.push(makeTicket(2));
  await refresh();
  expect(notes).toBe(3);
});

it('does not repeat the changed sound for the same changed ticket, nor when it is started', async () => {
  await open();
  replace(1, changed(1));
  await refresh();
  await settle(2000);
  await refresh();
  expect(notes).toBe(3);
  replace(1, changed(1, { status: 'IN_PROGRESS' }));
  await settle(2000);
  await refresh();
  expect(notes).toBe(3);
});

it('does not play the changed sound on first load, or with sound off, and keeps to one a second', async () => {
  queue.tickets = [changed(1)];
  await open();
  expect(notes).toBe(0);
  fireEvent.click(screen.getByRole('button', { name: 'Sound: on' }));
  replace(1, changed(1, { version: 3 }));
  await refresh();
  expect(notes).toBe(0);
  fireEvent.click(screen.getByRole('button', { name: 'Sound: off' }));
  replace(1, changed(1, { version: 4 }));
  await refresh();
  expect(notes).toBe(3);
  replace(1, changed(1, { version: 5 }));
  await refresh();
  expect(notes).toBe(3);
});

it('keeps the held-bump message out of the dimmed tickets', async () => {
  await open();
  // The bump is pressed while the hub still answers reads, but the send is lost: it is held.
  request.mockRejectedValueOnce(new api.HubError(0, 'NETWORK', 'Cannot reach the hub.'));
  fireEvent.click(screen.getByRole('button', { name: 'Bump #1' }));
  await settle();
  hubDown = true;
  await settle(10000);
  const held = screen.getByRole('region', { name: 'Pending action' });
  const dimmed = document.querySelector('.kds-stale');
  expect(dimmed).not.toBeNull();
  expect(held.className).toContain('kds-pending');
  // Not inside the dimmed tickets, and no dimmed ancestor either.
  expect(dimmed?.contains(held)).toBe(false);
  expect(held.closest('.kds-stale')).toBeNull();
  expect(held.parentElement?.className).not.toContain('kds-stale');
});

// Job 4 and 5 on the card.
it('shows a first ticket plainly and a changed one as Changed', async () => {
  await open();
  expect(screen.queryByText('Changed')).toBeNull();
  expect(screen.queryByText(/ORIGINAL|revision|DINE_IN|WHOLE/)).toBeNull();
  expect(screen.getByText('Dine-in · Table 4')).toBeTruthy();
  expect(screen.getByText('Right half: Mushroom')).toBeTruthy();
  const changed = makeTicket(1);
  changed.kind = 'MODIFIED';
  changed.changes = [
    { lineId: 'x', quantity: 1, action: 'ADD', kitchen: { name: 'Garlic bread', modifiers: [] } },
  ];
  queue.tickets = [changed];
  await refresh();
  expect(screen.getByText('Changed').className).toContain('kds-badge-changed');
  expect(screen.getByText('Add · 1 × Garlic bread')).toBeTruthy();
});

it('puts a word and a mark on a late ticket, not only a colour', async () => {
  const late = makeTicket(1);
  late.firedAt = new Date(NOON.getTime() - 25 * 60000).toISOString();
  queue.tickets = [late];
  await open();
  expect(screen.getByText('⚠ Late · 25 min')).toBeTruthy();
});
