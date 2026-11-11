import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from '../src/App';
import { memoryOutbox } from '../src/outbox';
import {
  initialMemory,
  look,
  REMINDER_MS,
  SOUND_GAP_MS,
  STALE_MS,
  type ArrivalMemory,
} from '../src/shell/arrivals';
import type { DraftOrdersWaiting } from '../src/shell/useAiOrdersWaiting';
import { DEVICE_TOKEN, DOWN, FakeHub, type FakeResponse } from './fake-hub';

const DEVICE_KEY = 'cassidys.pos.deviceToken';
const START = Date.parse('2026-11-10T18:00:00.000Z');

// ---- the timing rules on their own ------------------------------------------------------

function waiting(
  count: number,
  answeredAt: number | undefined,
  createdAt = new Date(START).toISOString(),
): DraftOrdersWaiting {
  return {
    count,
    orders: Array.from({ length: count }, (_, i) => ({ id: `o-${String(i)}`, createdAt })),
    answeredAt,
  };
}
const none = waiting(0, START);

describe('arrival rules', () => {
  it('a rise sounds and announces once; the same count again says nothing', () => {
    const first = look(initialMemory(), {
      now: START,
      waiting: { WEB: waiting(1, START), AI_PHONE: none },
      openOrderId: undefined,
    });
    expect(first.sound).toBe(true);
    expect(first.arrived).toEqual(['WEB']);
    const again = look(first.memory, {
      now: START + 15_000,
      waiting: { WEB: waiting(1, START + 15_000), AI_PHONE: none },
      openOrderId: undefined,
    });
    expect(again.sound).toBe(false);
    expect(again.arrived).toEqual([]);
  });

  it('a count that only falls makes no sound', () => {
    const memory: ArrivalMemory = { seen: { WEB: 3, AI_PHONE: 2 }, lastSoundAt: undefined };
    const fell = look(memory, {
      now: START,
      waiting: { WEB: waiting(1, START), AI_PHONE: waiting(0, START) },
      openOrderId: undefined,
    });
    expect(fell.sound).toBe(false);
    expect(fell.arrived).toEqual([]);
    expect(fell.memory.seen).toEqual({ WEB: 1, AI_PHONE: 0 });
  });

  it('never sounds twice within 20 seconds, but still announces the second arrival', () => {
    const first = look(initialMemory(), {
      now: START,
      waiting: { WEB: waiting(1, START), AI_PHONE: none },
      openOrderId: undefined,
    });
    const soon = look(first.memory, {
      now: START + SOUND_GAP_MS - 1,
      waiting: { WEB: waiting(1, START), AI_PHONE: waiting(1, START + SOUND_GAP_MS - 1) },
      openOrderId: undefined,
    });
    expect(soon.sound).toBe(false);
    expect(soon.arrived).toEqual(['AI_PHONE']);
    const later = look(soon.memory, {
      now: START + SOUND_GAP_MS,
      waiting: { WEB: waiting(2, START + SOUND_GAP_MS), AI_PHONE: waiting(1, START) },
      openOrderId: undefined,
    });
    expect(later.sound).toBe(true);
  });

  it('reminds every two minutes while an order has waited that long, unless it is open here', () => {
    const first = look(initialMemory(), {
      now: START,
      waiting: { WEB: waiting(1, START), AI_PHONE: none },
      openOrderId: undefined,
    });
    const early = look(first.memory, {
      now: START + REMINDER_MS - 1,
      waiting: { WEB: waiting(1, START + REMINDER_MS - 1), AI_PHONE: none },
      openOrderId: undefined,
    });
    expect(early.sound).toBe(false);
    const due = look(early.memory, {
      now: START + REMINDER_MS,
      waiting: { WEB: waiting(1, START + REMINDER_MS), AI_PHONE: none },
      openOrderId: undefined,
    });
    expect(due.sound).toBe(true);
    expect(due.reminded).toEqual(['WEB']);
    // The cashier has that order open: no reminder for it.
    const open = look(first.memory, {
      now: START + REMINDER_MS,
      waiting: { WEB: waiting(1, START + REMINDER_MS), AI_PHONE: none },
      openOrderId: 'o-0',
    });
    expect(open.sound).toBe(false);
  });

  it('counts the hub has not confirmed for a minute raise nothing, and keep the last seen count', () => {
    const memory: ArrivalMemory = { seen: { WEB: 1, AI_PHONE: 0 }, lastSoundAt: START };
    const quiet = look(memory, {
      now: START + STALE_MS + REMINDER_MS,
      waiting: { WEB: waiting(2, START), AI_PHONE: none },
      openOrderId: undefined,
    });
    expect(quiet.sound).toBe(false);
    expect(quiet.arrived).toEqual([]);
    expect(quiet.memory.seen.WEB).toBe(1);
  });
});

// ---- on the POS ---------------------------------------------------------------------------

/** A stubbed Web Audio API: counts the tones started. */
function stubAudio(): { tones: () => number } {
  let tones = 0;
  const param = () => ({ setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
  class FakeAudioContext {
    state = 'running';
    currentTime = 0;
    destination = {};
    createOscillator() {
      return {
        type: 'sine',
        frequency: param(),
        connect: vi.fn(),
        start: () => {
          tones += 1;
        },
        stop: vi.fn(),
      };
    }
    createGain() {
      return { gain: param(), connect: vi.fn() };
    }
    resume() {
      return Promise.resolve();
    }
  }
  vi.stubGlobal('AudioContext', FakeAudioContext);
  return { tones: () => tones };
}
/** Each sound is two tones. */
const sounds = (audio: { tones: () => number }) => audio.tones() / 2;

function webDraft(id: string, createdAt: string) {
  return {
    id,
    revision: 1,
    channel: 'WEB',
    fulfillmentStatus: 'DRAFT',
    paymentStatus: 'UNPAID',
    displayNumber: null,
    businessDate: null,
    createdAt,
    updatedAt: createdAt,
    fulfillmentType: 'PICKUP',
    scheduledAt: null,
    totalCents: 849,
    lineCount: 1,
  };
}

let hub: FakeHub;
/** What the hub answers for waiting web drafts; DOWN for a failed poll. */
let webOrders: ReturnType<typeof webDraft>[] | 'down';

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: START });
  localStorage.clear();
  sessionStorage.clear();
  webOrders = [];
  hub = new FakeHub()
    .withAuth()
    .withOrders()
    .on('GET', '/v1/health', {
      status: 200,
      body: {
        status: 'ok',
        location: { id: 'loc_hub', name: "Cassidy's Pizza · Test St" },
        cardPayments: false,
        onlineOrdering: true,
      },
    })
    .on('GET', '/v1/online-ordering', {
      status: 200,
      body: { configured: true, paused: false, lastReachedAt: new Date(START).toISOString() },
    })
    .on('GET', '/v1/orders', (call): FakeResponse => {
      const query = new URL(call.url, 'http://hub').searchParams;
      if (query.get('channel') === 'WEB') {
        if (webOrders === 'down') return DOWN;
        return { status: 200, body: { orders: webOrders } };
      }
      return { status: 200, body: { orders: [] } };
    });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function signIn(): Promise<void> {
  localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
  hub.install();
  render(<App outbox={memoryOutbox()} />);
  await screen.findByRole('heading', { name: 'Sign in' });
  for (const digit of '1234') fireEvent.click(screen.getByRole('button', { name: digit }));
  await act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return Promise.resolve();
  });
  await screen.findByRole('heading', { name: 'Start a new order' });
}

/** Moves the clock on to the next poll and lets its answer render. */
async function nextPoll(ms = 15_000): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await Promise.resolve();
  });
  await act(() => Promise.resolve());
}

/** The status header at the top of every screen. */
const header = (): HTMLElement => {
  const found = document.querySelector<HTMLElement>('header.ui-status-header');
  if (found === null) throw new Error('no status header');
  return found;
};
const marker = (name: RegExp) => within(header()).findByRole('button', { name });
const announcer = () => screen.getByTestId('arrival-announcer');

describe('order arrival alert (w12)', () => {
  it('shows on the order screen and the board, sounds and announces once for a new web order', async () => {
    const audio = stubAudio();
    await signIn();
    expect(within(header()).queryByRole('button', { name: /^Web \d/ })).toBeNull();

    webOrders = [webDraft('w-1', new Date(START).toISOString())];
    await nextPoll();
    const web = await marker(/^Web 1/);
    expect(web.className).toContain('pos-arrival-pulse');
    expect(sounds(audio)).toBe(1);
    expect(announcer().textContent).toBe('New web order waiting');

    // The same count on the next poll: no sound, no new announcement.
    await nextPoll();
    expect(sounds(audio)).toBe(1);

    // On an order in progress the marker is still there.
    fireEvent.keyDown(window, { key: 'F6' });
    await screen.findByRole('button', { name: /Send to kitchen/ });
    expect(await marker(/^Web 1/)).toBeTruthy();
  });

  it('opens the board on the web view from any other screen, and shows there too', async () => {
    webOrders = [webDraft('w-1', new Date(START).toISOString())];
    stubAudio();
    await signIn();
    fireEvent.click(await marker(/^Web 1/));
    const status = within(await screen.findByRole('group', { name: 'Status' }));
    expect(status.getByRole('button', { name: 'Web orders' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(await marker(/^Web 1/)).toBeTruthy();
  });

  it('never leaves an order in progress when pressed: it says to finish the order first', async () => {
    webOrders = [webDraft('w-1', new Date(START).toISOString())];
    stubAudio();
    await signIn();
    fireEvent.keyDown(window, { key: 'F6' });
    await screen.findByRole('button', { name: /Send to kitchen/ });
    fireEvent.click(await marker(/^Web 1/));
    expect(await screen.findByText('Finish this order first')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Send to kitchen/ })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Status' })).toBeNull();
    expect(hub.calls.some((c) => c.method === 'POST' && c.url.endsWith('/cancel'))).toBe(false);
  });

  it('no sound for a count that only falls, and not twice within 20 seconds', async () => {
    const audio = stubAudio();
    webOrders = [webDraft('w-1', new Date(START).toISOString())];
    await signIn();
    await marker(/^Web 1/);
    expect(sounds(audio)).toBe(1);

    // A second order 15 seconds later: announced, but no second sound yet.
    webOrders = [
      webDraft('w-1', new Date(START).toISOString()),
      webDraft('w-2', new Date(START + 15_000).toISOString()),
    ];
    await nextPoll();
    await marker(/^Web 2/);
    expect(sounds(audio)).toBe(1);

    webOrders = [webDraft('w-2', new Date(START + 15_000).toISOString())];
    await nextPoll();
    await marker(/^Web 1/);
    expect(sounds(audio)).toBe(1);
  });

  it('reminds every two minutes while an order waits', async () => {
    const audio = stubAudio();
    webOrders = [webDraft('w-1', new Date(START).toISOString())];
    await signIn();
    await marker(/^Web 1/);
    expect(sounds(audio)).toBe(1);
    for (let i = 0; i < 7; i += 1) await nextPoll(); // 105 seconds
    expect(sounds(audio)).toBe(1);
    await nextPoll(); // 120 seconds
    await nextPoll(5_000);
    expect(sounds(audio)).toBe(2);
  });

  it('with the sound switched off on this terminal: the marker stays, no sound', async () => {
    const audio = stubAudio();
    await signIn();
    const sound = screen.getByRole('button', { name: 'New order sound' });
    expect(sound.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(sound);
    expect(sound.getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem('cassidys.pos.arrivalSound')).toBe('off');

    webOrders = [webDraft('w-1', new Date(START).toISOString())];
    await nextPoll();
    expect(await marker(/^Web 1/)).toBeTruthy();
    expect(announcer().textContent).toBe('New web order waiting');
    expect(sounds(audio)).toBe(0);
  });

  it('a failed poll keeps the count on screen', async () => {
    stubAudio();
    webOrders = [webDraft('w-1', new Date(START).toISOString())];
    await signIn();
    await marker(/^Web 1/);
    webOrders = 'down';
    await nextPoll();
    await nextPoll();
    expect(await marker(/^Web 1/)).toBeTruthy();
  });

  it('a device that cannot play sound keeps the marker', async () => {
    // A constructor that refuses, as a browser does when sound is not allowed.
    vi.stubGlobal(
      'AudioContext',
      vi.fn(() => {
        throw new Error('NotAllowedError');
      }),
    );
    webOrders = [webDraft('w-1', new Date(START).toISOString())];
    await signIn();
    expect(await marker(/^Web 1/)).toBeTruthy();
    expect(announcer().textContent).toBe('New web order waiting');
  });

  it('no pulse when the device asks for reduced motion', async () => {
    stubAudio();
    vi.stubGlobal(
      'matchMedia',
      (query: string) =>
        ({
          matches: query.includes('reduce'),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    webOrders = [webDraft('w-1', new Date(START).toISOString())];
    await signIn();
    const web = await marker(/^Web 1/);
    expect(web.className).not.toContain('pos-arrival-pulse');
  });
});
