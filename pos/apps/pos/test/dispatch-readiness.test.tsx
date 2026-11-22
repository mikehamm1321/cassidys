import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  DispatchBoard as Board,
  DispatchOrder,
  DispatchPlanResponse,
} from '@cassidys/contracts';
import { DispatchBoard } from '../src/dispatch/DispatchBoard';
import { DriverShifts } from '../src/drivers/DriverShifts';
import { getDispatchBoard, sendDispatchCommand } from '../src/api/dispatch';
import { getDriverRoster, getDriverShift } from '../src/api/driver-shifts';
import { openDispatchBoardFeed, openDispatchFeed } from '../src/api/realtime';
import { getRouteSuggestions } from '../src/api/route-suggestions';
import { getDispatchPlan, sendPlanCommand } from '../src/api/dispatch-plan';
import { ApiError } from '../src/api/request';

/**
 * Q-82 (owner, 2026-11-22): a driver leaves only clocked in and with a cash bank. The board,
 * the assigned runs and the driver list say what is missing and offer the fix; a refusal from
 * the hub keeps its own words, not a generic error.
 */
vi.mock('../src/api/dispatch', () => ({ getDispatchBoard: vi.fn(), sendDispatchCommand: vi.fn() }));
vi.mock('../src/api/driver-shifts', () => ({
  getDriverRoster: vi.fn(),
  getDriverShift: vi.fn(),
  sendDriverCommand: vi.fn(),
}));
vi.mock('../src/api/realtime', () => ({
  openDispatchBoardFeed: vi.fn(),
  openDispatchFeed: vi.fn(),
}));
vi.mock('../src/api/route-suggestions', () => ({ getRouteSuggestions: vi.fn() }));
vi.mock('../src/api/dispatch-plan', () => ({ getDispatchPlan: vi.fn(), sendPlanCommand: vi.fn() }));
// The existing drivers' cash screen (Issue starting bank lives there); stubbed here.
vi.mock('../src/drivers/CashPanel', () => ({
  CashPanel: ({ shiftId, driverName }: { shiftId?: string; driverName?: string }) => (
    <p>{`Cash screen for ${driverName ?? ''} ${shiftId ?? ''}`}</p>
  ),
}));

const employee = (n: number) => `1111111${String(n)}-1111-4111-8111-111111111111`;
const shift = (n: number) => `2222222${String(n)}-2222-4222-8222-222222222222`;
type DriverRoster = Awaited<ReturnType<typeof getDriverRoster>>;
const BANK = 'Give Driver One their cash bank first (Drivers, Driver One, Issue bank).';
const CLOCK = 'Driver One is not clocked in. Clock in first.';
function order(n: number): DispatchOrder {
  return {
    id: `00000000-0000-4000-8000-000000000${String(n).padStart(3, '0')}`,
    revision: 4,
    displayNumber: n,
    businessDate: '2026-11-22',
    fulfillmentStatus: 'READY',
    paymentStatus: 'UNPAID',
    totalCents: 2005,
    promisedAt: null,
    lineCount: 1,
    note: null,
    customer: null,
    zone: null,
    location: null,
  };
}
const board = (): Board => ({
  asOf: '2026-11-22T20:00:00Z',
  readyOrders: [order(1)],
  runs: [],
  truncated: { orders: false, runs: false },
});
const roster = (facts: { clockedIn?: boolean; bankIssued?: boolean } = {}): DriverRoster => ({
  drivers: [
    {
      employeeId: employee(1),
      name: 'Driver One',
      eligible: true,
      ...(facts.clockedIn === undefined ? {} : { clockedIn: facts.clockedIn }),
      shift: {
        id: shift(1),
        version: 1,
        availability: 'AVAILABLE',
        ...(facts.bankIssued === undefined ? {} : { bankIssued: facts.bankIssued }),
      },
    },
  ],
  truncated: false,
});
const mountBoard = (cashAccess: 'NONE' | 'MANAGE' = 'MANAGE') =>
  render(
    <DispatchBoard
      employeeId={employee(9)}
      deviceId="device"
      locationId="location"
      onBack={vi.fn()}
      cashAccess={cashAccess}
    />,
  );
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(getDispatchBoard).mockResolvedValue(board());
  vi.mocked(getDriverRoster).mockResolvedValue(roster());
  vi.mocked(openDispatchBoardFeed).mockReturnValue({ close: vi.fn() });
  vi.mocked(openDispatchFeed).mockReturnValue({ close: vi.fn() });
  vi.mocked(getRouteSuggestions).mockResolvedValue({ status: 'OFF' });
  vi.mocked(getDispatchPlan).mockResolvedValue({ status: 'OFF' });
  vi.mocked(sendDispatchCommand).mockResolvedValue({
    runId: '33333333-3333-4333-8333-333333333333',
    version: 1,
  });
});

async function departOne() {
  fireEvent.click(await screen.findByRole('button', { name: 'Add #1' }));
  fireEvent.click(button('Choose Driver One'));
  fireEvent.click(button('Review departure'));
  fireEvent.click(button('Confirm departure'));
  await waitFor(() => {
    expect(sendDispatchCommand).toHaveBeenCalledOnce();
  });
}

describe('the dispatch board', () => {
  it('a driver without a bank cannot be chosen, says why, and the fix opens the cash screen', async () => {
    vi.mocked(getDriverRoster).mockResolvedValue(roster({ clockedIn: true, bankIssued: false }));
    mountBoard();
    await screen.findByText('Needs cash bank');
    expect(button('Choose Driver One').disabled).toBe(true);
    fireEvent.click(button('Issue bank for Driver One'));
    const sheet = await screen.findByRole('dialog', { name: 'Cash bank — Driver One' });
    expect(within(sheet).getByText(`Cash screen for Driver One ${shift(1)}`)).toBeTruthy();
  });

  it('a driver not clocked in says so and offers no bank button for it', async () => {
    vi.mocked(getDriverRoster).mockResolvedValue(roster({ clockedIn: false, bankIssued: true }));
    mountBoard();
    await screen.findByText('Not clocked in on the time clock');
    expect(button('Choose Driver One').disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Issue bank for Driver One' })).toBeNull();
  });

  it('a departure the hub refuses for the bank shows its words and the Issue bank button', async () => {
    vi.mocked(sendDispatchCommand).mockRejectedValueOnce(
      new ApiError(409, 'DRIVER_BANK_NOT_ISSUED', BANK),
    );
    mountBoard();
    await departOne();
    expect(await screen.findByText(BANK)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Issue bank for Driver One' }));
    expect(await screen.findByRole('dialog', { name: 'Cash bank — Driver One' })).toBeTruthy();
    // Done: the refusal goes and the board reads again.
    const reads = vi.mocked(getDispatchBoard).mock.calls.length;
    fireEvent.click(button('Done'));
    await waitFor(() => {
      expect(screen.queryByText(BANK)).toBeNull();
    });
    expect(vi.mocked(getDispatchBoard).mock.calls.length).toBeGreaterThan(reads);
  });

  it('without cash rights the refusal says to ask a manager', async () => {
    vi.mocked(sendDispatchCommand).mockRejectedValueOnce(
      new ApiError(409, 'DRIVER_BANK_NOT_ISSUED', BANK),
    );
    mountBoard('NONE');
    await departOne();
    expect(await screen.findByText(BANK)).toBeTruthy();
    expect(screen.getByText('Ask a manager to issue the cash bank, then try again.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Issue bank for Driver One' })).toBeNull();
  });

  it('a departure refused for the clock-in says where to clock in', async () => {
    vi.mocked(sendDispatchCommand).mockRejectedValueOnce(
      new ApiError(409, 'DRIVER_NOT_CLOCKED_IN', CLOCK),
    );
    mountBoard();
    await departOne();
    expect(await screen.findByText(CLOCK)).toBeTruthy();
    expect(
      screen.getByText('Clock in on the Time clock (sign-in screen), then try again.'),
    ).toBeTruthy();
  });
});

describe('assigned runs', () => {
  const plan = (): Extract<DispatchPlanResponse, { status: 'OK' }> => ({
    status: 'OK',
    asOf: '2026-11-22T20:00:00Z',
    runs: [],
    waiting: [{ order: order(103), ready: true, reason: 'NO_DRIVER' }],
    drivers: [
      {
        shiftId: shift(1),
        employeeId: employee(1),
        name: 'Driver One',
        state: 'UNAVAILABLE',
        lineNumber: null,
        needs: ['CASH_BANK'],
      },
      {
        shiftId: shift(2),
        employeeId: employee(2),
        name: 'Driver Two',
        state: 'UNAVAILABLE',
        lineNumber: null,
        needs: ['CLOCK_IN'],
      },
    ],
  });
  it('says why no run is going out, per driver, with the fix', async () => {
    vi.mocked(getDispatchPlan).mockResolvedValue(plan());
    mountBoard();
    const panel = within(await screen.findByRole('region', { name: 'Assigned runs' }));
    expect(panel.getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual([
      'Driver One · Needs cash bank',
      'Driver Two · Not clocked in on the time clock',
    ]);
    expect(
      panel.getByText(
        'No driver can leave yet: Driver One (needs cash bank), Driver Two (not clocked in on the time clock).',
      ),
    ).toBeTruthy();
    expect(
      panel.getAllByText('Clock in on the Time clock (sign-in screen), then try again.'),
    ).toHaveLength(1);
    fireEvent.click(panel.getByRole('button', { name: 'Issue bank for Driver One' }));
    expect(await screen.findByRole('dialog', { name: 'Cash bank — Driver One' })).toBeTruthy();
  });

  it('a Start refused for the bank keeps the hub’s words instead of "the runs changed"', async () => {
    vi.mocked(getDispatchPlan).mockResolvedValue({
      ...plan(),
      runs: [
        {
          shiftId: shift(3),
          employeeId: employee(3),
          driverName: 'Driver Three',
          version: 2,
          locked: false,
          waitMinutes: 0,
          reason: 'planned',
          stops: [{ order: order(104), ready: true }],
        },
      ],
      drivers: [
        {
          shiftId: shift(3),
          employeeId: employee(3),
          name: 'Driver Three',
          state: 'AT_SHOP',
          lineNumber: 1,
        },
      ],
    });
    const words = 'Give Driver Three their cash bank first (Drivers, Driver Three, Issue bank).';
    vi.mocked(sendPlanCommand).mockRejectedValueOnce(
      new ApiError(409, 'DRIVER_BANK_NOT_ISSUED', words),
    );
    mountBoard();
    const panel = within(await screen.findByRole('region', { name: 'Assigned runs' }));
    fireEvent.click(panel.getByRole('button', { name: 'Start run for Driver Three' }));
    expect(await panel.findByText(words)).toBeTruthy();
    expect(panel.queryByText(/The assigned runs changed/)).toBeNull();
    expect(panel.getByRole('button', { name: 'Issue bank for Driver Three' })).toBeTruthy();
  });
});

describe('the driver list', () => {
  it('says what a driver on shift still needs and offers Issue bank to a cash manager', async () => {
    vi.mocked(getDriverRoster).mockResolvedValue(roster({ clockedIn: false, bankIssued: false }));
    vi.mocked(getDriverShift).mockResolvedValue({
      id: shift(1),
      employeeId: employee(1),
      locationId: '44444444-4444-4444-8444-444444444444',
      version: 1,
      status: 'OPEN',
      availability: 'AVAILABLE',
      bankCents: 2000,
      openedAt: '2026-11-22T19:00:00.000Z',
      closedAt: null,
    });
    render(
      <DriverShifts
        employeeId={employee(9)}
        deviceId="device"
        locationId="location"
        canManage
        cashAccess="MANAGE"
      />,
    );
    expect(
      await screen.findByText(
        'Cannot leave on a run yet: not clocked in on the time clock · needs cash bank',
      ),
    ).toBeTruthy();
    fireEvent.click(button('Manage Driver One'));
    expect(
      await screen.findByText(
        'Driver One is not clocked in. Clock in on the Time clock (sign-in screen), then try again.',
      ),
    ).toBeTruthy();
    fireEvent.click(button('Issue bank for Driver One'));
    expect(await screen.findByText(`Cash screen for Driver One ${shift(1)}`)).toBeTruthy();
  });
});
