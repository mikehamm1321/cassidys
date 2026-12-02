import assert from 'node:assert/strict';

/**
 * Only used after dispatch-live verifies its synthetic manifest and local hub.
 * Cleanup never creates payment/settlement facts to make an operational test pass.
 * @param {string} shiftId
 * @param {{
 * getShift: (id: string) => Promise<{id: string, status: string, version: number}>,
 * getCash: (id: string) => Promise<{activeRun: boolean, cash: {status: string}, orders: {fulfillmentStatus: string, dueCents: number | null}[]}>,
 * closeShift: (shift: {id: string, status: string, version: number}) => Promise<unknown>
 * }} io
 * @param {boolean} allowRetainedFinancialWork Operational-only scenarios retain unpaid fixtures.
 */
export async function cleanupDriverShift(shiftId, io, allowRetainedFinancialWork) {
  const shift = await io.getShift(shiftId);
  assert.equal(shift.id, shiftId, 'Cleanup shift identity mismatch');
  if (shift.status === 'CLOSED') return { shiftId, status: 'CLOSED' };
  assert.equal(shift.status, 'OPEN', 'Unexpected cleanup shift status');
  const view = await io.getCash(shiftId);
  assert.equal(view.activeRun, false, 'Cleanup must return the active run first');
  assert.ok(['UNSTARTED', 'OPEN', 'SETTLED'].includes(view.cash.status), 'Unexpected cash status');
  const unpaid = view.orders.some(
    (order) => order.fulfillmentStatus === 'DELIVERED' && order.dueCents !== 0,
  );
  const reason = unpaid
    ? 'UNPAID_DELIVERIES'
    : view.cash.status === 'OPEN'
      ? 'UNSETTLED_CASH'
      : null;
  if (reason) {
    assert.ok(allowRetainedFinancialWork, `Cash scenario cleanup blocked: ${reason}`);
    return { shiftId, status: 'RETAINED', reason };
  }
  await io.closeShift(shift);
  const saved = await io.getShift(shiftId);
  assert.equal(saved.id, shiftId, 'Cleanup shift identity mismatch');
  assert.equal(saved.status, 'CLOSED', 'Cleanup shift still open after close acknowledgement');
  return { shiftId, status: 'CLOSED' };
}
