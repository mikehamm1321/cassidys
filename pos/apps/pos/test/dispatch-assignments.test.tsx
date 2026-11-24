import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  DispatchBoard as Board,
  DispatchOrder,
  DispatchPlanCommand,
  DispatchPlanResponse,
} from '@cassidys/contracts';
import { DispatchBoard } from '../src/dispatch/DispatchBoard';
import { getDispatchBoard, sendDispatchCommand } from '../src/api/dispatch';
import { getDriverRoster } from '../src/api/driver-shifts';
import { openDispatchBoardFeed } from '../src/api/realtime';
import { getRouteSuggestions } from '../src/api/route-suggestions';
import { getDispatchPlan, sendPlanCommand, type SavedPlanCommand } from '../src/api/dispatch-plan';
import type * as DispatchPlanApi from '../src/api/dispatch-plan';
import { ApiError } from '../src/api/request';
import { FakeHub, envelope } from './fake-hub';

vi.mock('../src/api/dispatch', () => ({ getDispatchBoard: vi.fn(), sendDispatchCommand: vi.fn() }));
vi.mock('../src/api/driver-shifts', () => ({ getDriverRoster: vi.fn() }));
vi.mock('../src/api/realtime', () => ({ openDispatchBoardFeed: vi.fn() }));
vi.mock('../src/api/route-suggestions', () => ({ getRouteSuggestions: vi.fn() }));
vi.mock('../src/api/dispatch-plan', () => ({ getDispatchPlan: vi.fn(), sendPlanCommand: vi.fn() }));

// Synthetic people and places only.
const employee = (n: number) => `1111111${String(n)}-1111-4111-8111-111111111111`;
const shift = (n: number) => `2222222${String(n)}-2222-4222-8222-222222222222`;
const orderId = (n: number) => `00000000-0000-4000-8000-000000000${String(n).padStart(3, '0')}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function order(n: number, promisedAt = '2026-11-08T20:30:00Z'): DispatchOrder {
  return {
    id: orderId(n),
    revision: 4,
    displayNumber: n,
    businessDate: '2026-11-08',
    fulfillmentStatus: 'READY',
    paymentStatus: 'UNPAID',
    totalCents: 2005,
    promisedAt,
    lineCount: 1,
    note: null,
    customer: {
      name: `Guest ${String(n)}`,
      address: {
        label: 'Home',
        line1: `${String(n)} Sample Lane`,
        line2: '',
        city: 'Test',
        region: 'CA',
        postalCode: '95076',
        country: 'US',
        instructions: '',
      },
    },
    zone: null,
    location: null,
  };
}
function board(): Board {
  return {
    asOf: '2026-11-08T20:00:00Z',
    readyOrders: [order(1)],
    runs: [],
    truncated: { orders: false, runs: false },
  };
}
/**
 * Driver One is next with #101 (late, ready) then #102 (not marked ready); Driver Two is second
 * with a run a manager locked; Driver Three is out; Driver Four is unavailable. Waiting: #103
 * for a driver, #104 held, #105 still being made.
 */
function plan(): DispatchPlanResponse {
  return {
    status: 'OK',
    asOf: '2026-11-08T20:00:00Z',
    runs: [
      {
        shiftId: shift(1),
        employeeId: employee(1),
        driverName: 'Driver One',
        version: 3,
        locked: false,
        waitMinutes: 4,
        reason: 'same direction, 0.5 miles apart',
        stops: [
          { order: order(101, '2026-11-08T19:55:00Z'), ready: true },
          { order: order(102), ready: false },
        ],
      },
      {
        shiftId: shift(2),
        employeeId: employee(2),
        driverName: 'Driver Two',
        version: 7,
        locked: true,
        waitMinutes: 0,
        reason: 'set by a manager',
        stops: [{ order: order(106), ready: true }],
      },
    ],
    waiting: [
      { order: order(103), ready: true, reason: 'NO_DRIVER' },
      { order: order(104), ready: true, reason: 'HELD' },
      { order: order(105), ready: false, reason: 'NOT_READY' },
    ],
    drivers: [
      // Out of order on purpose: the panel shows the line first.
      {
        shiftId: shift(4),
        employeeId: employee(4),
        name: 'Driver Four',
        state: 'UNAVAILABLE',
        lineNumber: null,
      },
      {
        shiftId: shift(2),
        employeeId: employee(2),
        name: 'Driver Two',
        state: 'AT_SHOP',
        lineNumber: 2,
      },
      {
        shiftId: shift(3),
        employeeId: employee(3),
        name: 'Driver Three',
        state: 'OUT',
        lineNumber: null,
      },
      {
        shiftId: shift(1),
        employeeId: employee(1),
        name: 'Driver One',
        state: 'AT_SHOP',
        lineNumber: 1,
      },
    ],
  };
}
const mount = () =>
  render(
    <DispatchBoard
      employeeId={employee(9)}
      deviceId="device"
      locationId="location"
      onBack={vi.fn()}
    />,
  );
const panel = async () => within(await screen.findByRole('region', { name: 'Assigned runs' }));
const sent = (call = 0): SavedPlanCommand | undefined =>
  vi.mocked(sendPlanCommand).mock.calls[call]?.[0];
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(getDispatchBoard).mockResolvedValue(board());
  vi.mocked(getDriverRoster).mockResolvedValue({
    drivers: [
      {
        employeeId: employee(1),
        name: 'Driver One',
        eligible: true,
        shift: { id: shift(1), version: 1, availability: 'AVAILABLE' },
      },
    ],
    truncated: false,
  });
  vi.mocked(openDispatchBoardFeed).mockReturnValue({ close: vi.fn() });
  vi.mocked(sendDispatchCommand).mockResolvedValue({
    runId: '33333333-3333-4333-8333-333333333333',
    version: 1,
  });
  vi.mocked(getRouteSuggestions).mockResolvedValue({ status: 'OFF' });
  vi.mocked(getDispatchPlan).mockResolvedValue(plan());
  vi.mocked(sendPlanCommand).mockResolvedValue({ ok: true });
});
afterEach(() => vi.restoreAllMocks());

/** The board's own pick-and-depart still works next to the panel. */
async function departByHand() {
  fireEvent.click(await screen.findByRole('button', { name: 'Add #1' }));
  fireEvent.click(button('Choose Driver One'));
  fireEvent.click(button('Review departure'));
  fireEvent.click(button('Confirm departure'));
  await waitFor(() => {
    expect(sendDispatchCommand).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(sendDispatchCommand).mock.calls[0]?.[0].command).toMatchObject({
    type: 'DEPART',
    shiftId: shift(1),
    stops: [{ orderId: orderId(1), expectedRevision: 4 }],
  });
}

describe('quiet states', () => {
  it.each([
    ['off', () => Promise.resolve({ status: 'OFF' } as const), 'Automatic assignment is off.'],
    [
      'not set up',
      () => Promise.resolve({ status: 'NOT_CONFIGURED' } as const),
      'Automatic assignment needs the shop’s position (Back office, Store settings).',
    ],
    [
      'unreachable',
      () => Promise.reject(new ApiError(0, 'NETWORK', 'Cannot reach the hub')),
      'Automatic assignment is unavailable right now. Use the board below.',
    ],
    [
      'failing',
      () => Promise.reject(new ApiError(503, 'DISPATCH_PLAN_UNAVAILABLE', 'x')),
      'Automatic assignment is unavailable right now. Use the board below.',
    ],
  ])(
    'shows one quiet line when automatic assignment is %s and the board works',
    async (_n, answer, line) => {
      vi.mocked(getDispatchPlan).mockImplementation(answer);
      mount();
      await screen.findByText(line);
      expect(screen.queryByRole('region', { name: 'Assigned runs' })).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      await departByHand();
      expect(sendPlanCommand).not.toHaveBeenCalled();
    },
  );

  it('gives no panel at all to someone the hub will not show the plan to', async () => {
    vi.mocked(getDispatchPlan).mockRejectedValue(new ApiError(403, 'PERMISSION_DENIED', 'No'));
    mount();
    await screen.findByRole('button', { name: 'Add #1' });
    await waitFor(() => {
      expect(getDispatchPlan).toHaveBeenCalled();
    });
    expect(screen.queryByRole('region', { name: 'Assigned runs' })).toBeNull();
    expect(screen.queryByText(/Automatic assignment/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the line and the runs', () => {
  it('shows the drivers in line order with their runs, stops in drop order, and the waiting', async () => {
    mount();
    const p = await panel();
    expect(p.getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual([
      'Driver One · Next up',
      'Driver Two · Number 2 in line',
      'Driver Three · On the road',
      'Driver Four · Unavailable',
    ]);
    const [one, two] = p.getAllByRole('article');
    if (!one || !two) throw new Error('Missing driver cards');
    const stops = within(one)
      .getAllByRole('listitem')
      .map((li) => li.querySelector('p')?.textContent);
    expect(stops).toEqual([
      '#101 · 101 Sample Lane · Due ' +
        new Date('2026-11-08T19:55:00Z').toLocaleTimeString([], {
          hour: 'numeric',
          minute: '2-digit',
        }) +
        ' · Late',
      '#102 · 102 Sample Lane · Due ' +
        new Date('2026-11-08T20:30:00Z').toLocaleTimeString([], {
          hour: 'numeric',
          minute: '2-digit',
        }) +
        ' · Not marked ready',
    ]);
    expect(within(one).getByText('Same direction, 0.5 miles apart')).toBeTruthy();
    expect(within(one).getByText('Food up in about 4 min')).toBeTruthy();
    expect(within(one).queryByText('Set by a manager')).toBeNull();
    // Driver Two's run is locked and has nothing to wait for.
    expect(within(two).getByText('Set by a manager')).toBeTruthy();
    // Said once: the hub's reason for a locked run is the same words.
    expect(within(two).getAllByText(/set by a manager/i)).toHaveLength(1);
    expect(within(two).queryByText(/Food up/)).toBeNull();
    // Waiting, most urgent first as the hub sent them, each with its reason in words.
    const waiting = p.getAllByRole('list').at(-1);
    if (!waiting) throw new Error('Missing waiting list');
    expect(
      within(waiting)
        .getAllByRole('listitem')
        .map((li) => li.querySelectorAll('p')[1]?.textContent),
    ).toEqual(['Waiting for a driver', 'Held by a manager', 'Still being made']);
    expect(p.getByRole('button', { name: 'Release #104' })).toBeTruthy();
    expect(p.queryByRole('button', { name: 'Release #103' })).toBeNull();
    // No names or phones in the panel: the board's own cards carry those.
    expect(p.queryByText(/Guest/)).toBeNull();
    // Plain words for staff.
    expect(p.queryByText(/version/i)).toBeNull();
  });

  it('reads the plan again whenever the board is read again', async () => {
    mount();
    await panel();
    const before = vi.mocked(getDispatchPlan).mock.calls.length;
    await act(() => {
      vi.mocked(openDispatchBoardFeed).mock.calls[0]?.[0].onRefresh();
      return Promise.resolve();
    });
    await waitFor(() => {
      expect(getDispatchPlan).toHaveBeenCalledTimes(before + 1);
    });
    fireEvent.click(button('Refresh dispatch'));
    await waitFor(() => {
      expect(getDispatchPlan).toHaveBeenCalledTimes(before + 2);
    });
  });

  it('drops the panel with the board when the board read is denied', async () => {
    mount();
    await (await panel()).findByText(/101 Sample Lane/);
    vi.mocked(getDispatchBoard).mockRejectedValueOnce(
      new ApiError(403, 'PERMISSION_DENIED', 'Access removed'),
    );
    await act(() => {
      vi.mocked(openDispatchBoardFeed).mock.calls[0]?.[0].onRefresh();
      return Promise.resolve();
    });
    await screen.findByText('Access removed');
    expect(screen.queryByText(/Sample Lane/)).toBeNull();
    expect(screen.queryByRole('region', { name: 'Assigned runs' })).toBeNull();
  });
});

describe('each action sends exactly its command', () => {
  const cases: [string, string[], DispatchPlanCommand][] = [
    [
      'Move up',
      ['Move #102 up'],
      {
        type: 'REORDER',
        shiftId: shift(1),
        expectedVersion: 3,
        orderIds: [orderId(102), orderId(101)],
      },
    ],
    [
      'Move down',
      ['Move #101 down'],
      {
        type: 'REORDER',
        shiftId: shift(1),
        expectedVersion: 3,
        orderIds: [orderId(102), orderId(101)],
      },
    ],
    ['Hold a planned stop', ['Hold #101'], { type: 'HOLD', orderId: orderId(101) }],
    ['Hold a waiting order', ['Hold #103'], { type: 'HOLD', orderId: orderId(103) }],
    ['Release', ['Release #104'], { type: 'RELEASE', orderId: orderId(104) }],
    [
      'Move to another driver',
      ['Move #101 to…', 'Give #101 to Driver Two'],
      { type: 'ASSIGN', orderId: orderId(101), shiftId: shift(2) },
    ],
    [
      'Assign a waiting order',
      ['Assign #103 to…', 'Give #103 to Driver One'],
      { type: 'ASSIGN', orderId: orderId(103), shiftId: shift(1) },
    ],
    ['Lock', ['Lock Driver One’s run'], { type: 'LOCK', shiftId: shift(1), expectedVersion: 3 }],
    [
      'Unlock',
      ['Let the planner manage Driver Two’s run'],
      { type: 'UNLOCK', shiftId: shift(2), expectedVersion: 7 },
    ],
    ['Plan again', ['Plan again now'], { type: 'REPLAN' }],
  ];
  it.each(cases)('%s', async (_name, presses, command) => {
    mount();
    await panel();
    for (const name of presses) fireEvent.click(await screen.findByRole('button', { name }));
    await waitFor(() => {
      expect(sendPlanCommand).toHaveBeenCalledOnce();
    });
    expect(sent()?.command).toEqual(command);
    expect(sent()?.key).toMatch(UUID);
  });

  it('offers only the other drivers in line when moving a stop, and none whose run is full', async () => {
    const full = plan();
    if (full.status !== 'OK' || !full.runs[1]) throw new Error('fixture');
    full.runs[1].stops = [106, 107, 108].map((n) => ({ order: order(n), ready: true }));
    vi.mocked(getDispatchPlan).mockResolvedValue(full);
    mount();
    fireEvent.click(await (await panel()).findByRole('button', { name: 'Move #101 to…' }));
    const sheet = within(screen.getByRole('dialog'));
    expect(sheet.queryByRole('button', { name: /Driver One/ })).toBeNull();
    expect(sheet.queryByRole('button', { name: /Driver Three|Driver Four/ })).toBeNull();
    expect(
      sheet.getByRole<HTMLButtonElement>('button', {
        name: 'Give #101 to Driver Two (run is full)',
      }).disabled,
    ).toBe(true);
    fireEvent.click(sheet.getByRole('button', { name: 'Keep it where it is' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sendPlanCommand).not.toHaveBeenCalled();
  });
});

describe('starting a run', () => {
  it('starts a run with every stop ready at once, without the food question', async () => {
    mount();
    fireEvent.click(
      await (await panel()).findByRole('button', { name: 'Start run for Driver Two' }),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => {
      expect(sendPlanCommand).toHaveBeenCalledOnce();
    });
    const command = sent()?.command;
    if (command?.type !== 'START') throw new Error('Expected START');
    expect(command.runId).toMatch(UUID);
    expect(command).toEqual({
      type: 'START',
      shiftId: shift(2),
      expectedVersion: 7,
      runId: command.runId,
      foodInHand: false,
    });
  });

  it('asks whether the food is in the bag when a stop is not marked ready, and says true only after Yes', async () => {
    mount();
    fireEvent.click(
      await (await panel()).findByRole('button', { name: 'Start run for Driver One' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Is all the food for this run in the bag?' });
    expect(within(dialog).getByText(/Not marked ready: #102\./)).toBeTruthy();
    expect(sendPlanCommand).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Not yet' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sendPlanCommand).not.toHaveBeenCalled();
    fireEvent.click(button('Start run for Driver One'));
    fireEvent.click(button('Yes, start the run'));
    await waitFor(() => {
      expect(sendPlanCommand).toHaveBeenCalledOnce();
    });
    expect(sent()?.command).toMatchObject({
      type: 'START',
      shiftId: shift(1),
      expectedVersion: 3,
      foodInHand: true,
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reads the board again after a run starts', async () => {
    mount();
    fireEvent.click(
      await (await panel()).findByRole('button', { name: 'Start run for Driver Two' }),
    );
    const boardReads = vi.mocked(getDispatchBoard).mock.calls.length;
    await waitFor(() => {
      expect(getDispatchBoard).toHaveBeenCalledTimes(boardReads + 1);
    });
  });
});

describe('sending', () => {
  it('a 409 reloads the plan and says it changed', async () => {
    vi.mocked(sendPlanCommand).mockRejectedValueOnce(new ApiError(409, 'PLAN_CHANGED', 'Stale'));
    mount();
    fireEvent.click(await (await panel()).findByRole('button', { name: 'Lock Driver One’s run' }));
    const reads = vi.mocked(getDispatchPlan).mock.calls.length;
    const alert = await (await panel()).findByRole('alert');
    expect(alert.textContent).toMatch(/assigned runs changed/);
    await waitFor(() => {
      expect(getDispatchPlan).toHaveBeenCalledTimes(reads + 1);
    });
    // A 409 is a clear answer: nothing to retry.
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('shows the hub’s message inside the panel, reloads, and the manual flow still works', async () => {
    vi.mocked(sendPlanCommand).mockRejectedValueOnce(
      new ApiError(422, 'ORDER_NOT_WAITING', 'That order is not waiting any more.'),
    );
    mount();
    fireEvent.click(await (await panel()).findByRole('button', { name: 'Hold #103' }));
    const reads = vi.mocked(getDispatchPlan).mock.calls.length;
    expect((await (await panel()).findByRole('alert')).textContent).toContain(
      'That order is not waiting any more.',
    );
    await waitFor(() => {
      expect(getDispatchPlan).toHaveBeenCalledTimes(reads + 1);
    });
    await departByHand();
  });

  it('disables every button while a command is in flight', async () => {
    let finish: (value: { ok: true }) => void = () => undefined;
    vi.mocked(sendPlanCommand).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    mount();
    const p = await panel();
    fireEvent.click(await p.findByRole('button', { name: 'Plan again now' }));
    const buttons = p.getAllByRole<HTMLButtonElement>('button');
    expect(buttons.length).toBeGreaterThan(10);
    expect(buttons.every((b) => b.disabled)).toBe(true);
    // A second press goes nowhere.
    fireEvent.click(button('Hold #101'));
    expect(sendPlanCommand).toHaveBeenCalledOnce();
    await act(() => {
      finish({ ok: true });
      return Promise.resolve();
    });
    await waitFor(() => {
      expect(button('Plan again now').disabled).toBe(false);
    });
  });

  it('retries a press whose reply was lost with the same key, and a new press gets a new key', async () => {
    vi.mocked(sendPlanCommand).mockRejectedValueOnce(
      new ApiError(0, 'NETWORK', 'Cannot reach the hub'),
    );
    mount();
    fireEvent.click(
      await (await panel()).findByRole('button', { name: 'Start run for Driver Two' }),
    );
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Try again' }).disabled).toBe(
        false,
      );
    });
    fireEvent.click(button('Try again'));
    await waitFor(() => {
      expect(sendPlanCommand).toHaveBeenCalledTimes(2);
    });
    expect(sent(1)).toEqual(sent(0));
    await waitFor(() => {
      expect(button('Plan again now').disabled).toBe(false);
    });
    fireEvent.click(button('Plan again now'));
    await waitFor(() => {
      expect(sendPlanCommand).toHaveBeenCalledTimes(3);
    });
    expect(sent(2)?.key).not.toBe(sent(0)?.key);
  });
});

describe('access', () => {
  it('every action is a focusable button whose name says which order or driver', async () => {
    mount();
    const p = await panel();
    await p.findByRole('button', { name: 'Move #102 up' });
    const buttons = p.getAllByRole<HTMLButtonElement>('button');
    for (const b of buttons) {
      expect(b.tagName).toBe('BUTTON');
      expect(b.getAttribute('type')).toBe('button');
      expect(b.tabIndex).toBeGreaterThanOrEqual(0);
      // A disabled end-of-list move is skipped by Tab on purpose; every other action takes focus.
      b.focus();
      if (!b.disabled) expect(document.activeElement).toBe(b);
      const name = b.textContent;
      expect(name === 'Plan again now' || /#\d+|Driver (One|Two)/.test(name)).toBe(true);
    }
    // The choosers and the food question are buttons too.
    fireEvent.click(p.getByRole('button', { name: 'Assign #103 to…' }));
    const sheet = within(screen.getByRole('dialog'));
    expect(sheet.getAllByRole('button').every((b) => b.tagName === 'BUTTON')).toBe(true);
    expect(sheet.getByRole('button', { name: 'Give #103 to Driver One' })).toBeTruthy();
    expect(sheet.getByRole('button', { name: 'Give #103 to Driver Two' })).toBeTruthy();
  });
});

describe('the request', () => {
  it('reads the plan and posts a command with its idempotency key', async () => {
    const real = await vi.importActual<typeof DispatchPlanApi>('../src/api/dispatch-plan');
    const hub = new FakeHub()
      .on('GET', '/v1/dispatch/plan', { status: 200, body: plan() })
      .on('POST', '/v1/dispatch/plan-commands', { status: 200, body: { ok: true } });
    hub.install();
    try {
      expect((await real.getDispatchPlan()).status).toBe('OK');
      const key = '44444444-4444-4444-8444-444444444444';
      await real.sendPlanCommand({ key, command: { type: 'HOLD', orderId: orderId(103) } });
      const [call] = hub.callsTo('POST', '/v1/dispatch/plan-commands');
      expect(call?.headers['idempotency-key']).toBe(key);
      expect(call?.body).toEqual({ type: 'HOLD', orderId: orderId(103) });
      hub.on('POST', '/v1/dispatch/plan-commands', envelope(409, 'PLAN_CHANGED', 'Changed'));
      await expect(
        real.sendPlanCommand({ key, command: { type: 'REPLAN' } }),
      ).rejects.toMatchObject({ status: 409, code: 'PLAN_CHANGED' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
