import { describe, expect, it, vi } from 'vitest';
import { cleanupDriverShift } from '../src/dispatch-cleanup.mjs';

function fixture() {
  const shift = { id: 'shift-1', status: 'OPEN', version: 3 };
  const cash = {
    activeRun: false,
    cash: { status: 'UNSTARTED' },
    orders: [] as { fulfillmentStatus: string; dueCents: number | null }[],
  };
  return {
    shift,
    cash,
    getShift: vi.fn(() => Promise.resolve({ ...shift })),
    getCash: vi.fn(() => Promise.resolve(cash)),
    closeShift: vi.fn(() => {
      shift.status = 'CLOSED';
      return Promise.resolve();
    }),
  };
}
describe('synthetic dispatch cleanup after cash guards', () => {
  it('retains an unpaid delivered shift without inventing cash or bypassing close guards', async () => {
    const f = fixture();
    f.cash.orders.push({ fulfillmentStatus: 'DELIVERED', dueCents: 1899 });
    expect(await cleanupDriverShift('shift-1', f, true)).toEqual({
      shiftId: 'shift-1',
      status: 'RETAINED',
      reason: 'UNPAID_DELIVERIES',
    });
    expect(f.closeShift).not.toHaveBeenCalled();
    expect(f.shift.status).toBe('OPEN');
  });
  it('never treats an unknown delivered balance as zero', async () => {
    const f = fixture();
    f.cash.orders.push({ fulfillmentStatus: 'DELIVERED', dueCents: null });
    expect((await cleanupDriverShift('shift-1', f, true)).status).toBe('RETAINED');
    expect(f.closeShift).not.toHaveBeenCalled();
  });
  it('retains actual unsettled cash and fails cash-mode acceptance instead of hiding it', async () => {
    const f = fixture();
    f.cash.cash.status = 'OPEN';
    expect(await cleanupDriverShift('shift-1', f, true)).toMatchObject({
      reason: 'UNSETTLED_CASH',
    });
    await expect(cleanupDriverShift('shift-1', f, false)).rejects.toThrow('UNSETTLED_CASH');
    expect(f.closeShift).not.toHaveBeenCalled();
  });
  it('cash mode fails for unpaid work even without a cash-state row', async () => {
    const f = fixture();
    f.cash.orders.push({ fulfillmentStatus: 'DELIVERED', dueCents: 100 });
    await expect(cleanupDriverShift('shift-1', f, false)).rejects.toThrow('UNPAID_DELIVERIES');
  });
  it.each(['UNSTARTED', 'SETTLED'])(
    'closes an eligible %s shift and verifies persisted status',
    async (status) => {
      const f = fixture();
      f.cash.cash.status = status;
      f.cash.orders.push({ fulfillmentStatus: 'DELIVERED', dueCents: 0 });
      expect(await cleanupDriverShift('shift-1', f, false)).toEqual({
        shiftId: 'shift-1',
        status: 'CLOSED',
      });
      expect(f.closeShift).toHaveBeenCalledOnce();
      expect(f.getShift).toHaveBeenCalledTimes(2);
    },
  );
  it('does not mutate an already closed shift', async () => {
    const f = fixture();
    f.shift.status = 'CLOSED';
    expect((await cleanupDriverShift('shift-1', f, false)).status).toBe('CLOSED');
    expect(f.getCash).not.toHaveBeenCalled();
    expect(f.closeShift).not.toHaveBeenCalled();
  });
  it('does not hide active runs, denied reads, failed closes or false acknowledgements', async () => {
    const active = fixture();
    active.cash.activeRun = true;
    await expect(cleanupDriverShift('shift-1', active, true)).rejects.toThrow('active run');
    const denied = fixture();
    denied.getCash.mockRejectedValue(new Error('403'));
    await expect(cleanupDriverShift('shift-1', denied, true)).rejects.toThrow('403');
    const failed = fixture();
    failed.closeShift.mockRejectedValue(new Error('409'));
    await expect(cleanupDriverShift('shift-1', failed, false)).rejects.toThrow('409');
    const falseAck = fixture();
    falseAck.closeShift.mockImplementation(() => Promise.resolve());
    await expect(cleanupDriverShift('shift-1', falseAck, false)).rejects.toThrow('still open');
  });
});
