import { describe, expect, it } from 'vitest';
import {
  checkBooks,
  runnerTenderNet,
  type HubFacts,
  type RunnerFacts,
  type TenderTotals,
} from '../src/load/books';

const zero: TenderTotals = { receivedCents: 0, refundedCents: 0, netCents: 0, tipCents: 0 };

/**
 * A tiny day worked out by hand: order A (pickup, 2,180 total: 2,000 + 180 tax) paid 2,500
 * cash, 320 change, 500 of it refunded after; order B (1,090) paid by card then cancelled
 * and the card refunded (undo, money returned); order C (delivery, 1,390 incl. 300 fee) the
 * driver collected in cash. Driver bank 1,000, handed in 2,390. Drawer opened with 20,000.
 */
function day(): { h: HubFacts; r: RunnerFacts } {
  const h: HubFacts = {
    businessDate: '2026-11-20',
    periodEnd: '2026-11-21T12:00:00.000Z',
    close: {
      sales: {
        orders: 2,
        grossCents: 3000,
        discountCents: 0,
        netCents: 3000,
        taxCents: 270,
        feeCents: 300,
        totalCents: 3570,
        voidedOrders: 1,
        voidedCents: 1090,
      },
      tenders: {
        // cash: 2,180 counter - 500 refund + 1,390 driver = 3,070; card 1,090 - 1,090 = 0
        cash: { receivedCents: 3570, refundedCents: 500, netCents: 3070, tipCents: 0 },
        credit: { receivedCents: 1090, refundedCents: 1090, netCents: 0, tipCents: 0 },
        online: zero,
        otherCard: zero,
        testCard: zero,
        shopNetCents: 3070,
        shopRefundedCents: 1590,
        counterCashCents: 1680,
        driverCashCents: 1390,
      },
      // 20,000 opening + 1,680 counter - 1,000 bank + 2,390 hand-in
      register: {
        movementCents: 23070,
        bankIssuedCents: 1000,
        handedInCents: 2390,
        cardTipsPaidCents: 0,
      },
    },
    noSaleCount: 1,
    ready: true,
    readiness: 'ready',
    closed: { status: 201, replaySame: true, againCode: 'BUSINESS_DAY_ALREADY_CLOSED' },
    orders: [
      order('A', 'COMPLETED', 'PARTIALLY_REFUNDED', 2000, 180, 0),
      order('B', 'CANCELLED', 'UNPAID', 1000, 90, 0),
      order('C', 'COMPLETED', 'PAID', 1000, 90, 300),
    ],
    payments: [
      pay('p1', 'A', 'CASH', 2180, 2500, 320),
      pay('p2', 'B', 'CARD_EXTERNAL', 1090, null, null),
      { ...pay('p3', 'B', 'CARD_EXTERNAL', -1090, null, null), reversesPaymentId: 'p2' },
      { ...pay('p4', 'C', 'CASH', 1390, null, null), shiftId: 's1' },
    ],
    journal: { transactions: 6, unbalanced: 0, totalCents: 0 },
    tickets: [
      {
        ticketId: 't1',
        orderId: 'A',
        stationId: 'st',
        purpose: 'PRODUCTION',
        kind: 'ORIGINAL',
        stationMode: 'PAPER',
        jobs: [{ id: 'j1', status: 'SENT', checkedOutcome: null, reprintOf: null }],
      },
    ],
    cancelTicketsPrint: false,
    firedOrderIds: ['A'],
    kitchenOrderIds: ['A'],
    stationsPerFire: 1,
    duplicateNumbers: 0,
    shifts: [
      { shiftId: 's1', status: 'CLOSED', settled: true, cashBalanceCents: 0, varianceCents: 0 },
    ],
    webResults: [],
  };
  const r: RunnerFacts = {
    orders: [
      { id: 'A', expect: 'COMPLETED', done: true, source: 'STAFF' },
      { id: 'B', expect: 'CANCELLED', done: true, source: 'STAFF' },
      { id: 'C', expect: 'COMPLETED', done: true, source: 'STAFF' },
    ],
    tenders: [
      {
        orderId: 'A',
        paymentId: 'p1',
        tender: 'CASH',
        amountCents: 2180,
        tenderedCents: 2500,
        changeCents: 320,
      },
      {
        orderId: 'B',
        paymentId: 'p2',
        tender: 'CREDIT',
        amountCents: 1090,
        tenderedCents: 1090,
        changeCents: 0,
      },
    ],
    undos: [
      {
        orderId: 'B',
        paymentId: 'p2',
        tender: 'CREDIT',
        amountCents: 1090,
        reason: 'MONEY_RETURNED',
      },
    ],
    corrections: [],
    refunds: [{ paymentId: 'p1', tender: 'CASH', amountCents: 500 }],
    driverCash: [{ orderId: 'C', shiftId: 's1', amountCents: 1390 }],
    banks: [{ shiftId: 's1', amountCents: 1000 }],
    handIns: [{ shiftId: 's1', amountCents: 2390 }],
    drawerOpeningCents: 20000,
    noSales: 1,
    duplicates: [{ kind: 'payment', same: true, detail: '' }],
    conflicts: { scenarios: 1, told: 1, resolved: 1 },
    web: [],
    printer: { accepted: new Map([['j1', 1]]), maybePrinted: new Set(), refused: 3 },
    faults: {
      hubStarts: 2,
      printerChecked: 1,
      soldOutAtSend: 1,
      soldOutAtOrder: 2,
      outsideArea: 1,
      outsideSubmitRefused: 1,
      expectedSoldOutAtSend: 1,
      expectedSoldOutAtOrder: 2,
      expectedOutside: 1,
      onlineDropped: 4,
      heldWrites: 3,
      expectedHeldOrders: 2,
    },
    unexpected: [],
    problems: [],
  };
  return { h, r };
}
function order(
  id: string,
  fulfillmentStatus: string,
  paymentStatus: string,
  subtotal: number,
  tax: number,
  fee: number,
) {
  return {
    id,
    businessDate: '2026-11-20',
    fulfillmentStatus,
    paymentStatus,
    type: fee ? 'DELIVERY' : 'PICKUP',
    scheduledAt: null,
    displayNumber: id.charCodeAt(0),
    priced: true,
    subtotalCents: subtotal,
    discountCents: 0,
    taxCents: tax,
    feeCents: fee,
    totalCents: subtotal + tax + fee,
    dueCents: 0,
  };
}
function pay(
  id: string,
  orderId: string,
  tenderType: string,
  amountCents: number,
  tendered: number | null,
  change: number | null,
) {
  return {
    id,
    orderId,
    tenderType,
    amountCents,
    tenderedCents: tendered,
    changeCents: change,
    tipCents: 0,
    shiftId: null,
    reversesPaymentId: null,
  };
}
const failing = (h: HubFacts, r: RunnerFacts) =>
  checkBooks(h, r)
    .filter((c) => !c.pass)
    .map((c) => c.name);

describe('the Friday-rush books (books.ts)', () => {
  it('passes a day that balances to the cent', () => {
    const { h, r } = day();
    expect(failing(h, r)).toEqual([]);
    expect(runnerTenderNet(r)).toMatchObject({
      cash: 3070,
      credit: 0,
      counterCash: 1680,
      driverCash: 1390,
    });
  });

  it('fails when the cash total is off by one cent, and says by how much', () => {
    const { h, r } = day();
    h.close.tenders.cash.netCents += 1;
    const check = checkBooks(h, r).find((c) => c.name.startsWith('Cash taken'));
    expect(check?.pass).toBe(false);
    expect(check?.detail).toContain('off by 1');
  });

  it('fails when an order is paid twice or a payment row has no press behind it', () => {
    const { h, r } = day();
    h.payments.push(pay('p9', 'A', 'CASH', 2180, 2180, 0));
    expect(failing(h, r)).toContain(
      'No order paid twice: one payment row per payment taken, never more than the total',
    );
  });

  // Q-79: an order for tomorrow paid today is tomorrow's sale; its money is "taken ahead".
  const takenAhead = () => {
    const { h, r } = day();
    h.orders.push({
      ...order('D', 'ACCEPTED', 'PAID', 1000, 90, 0),
      businessDate: null,
      displayNumber: null,
      scheduledAt: '2026-11-21T19:00:00.000Z',
    });
    h.payments.push(pay('p5', 'D', 'CARD_EXTERNAL', 1090, null, null));
    h.close.tenders.credit = {
      receivedCents: 2180,
      refundedCents: 1090,
      netCents: 1090,
      tipCents: 0,
    };
    h.close.tenders.shopNetCents += 1090;
    r.orders.push({ id: 'D', expect: 'ACCEPTED', done: true, source: 'STAFF' });
    r.tenders.push({
      orderId: 'D',
      paymentId: 'p5',
      tender: 'CREDIT',
      amountCents: 1090,
      tenderedCents: 1090,
      changeCents: 0,
    });
    return { h, r };
  };

  it('balances a day with money taken ahead for an order made tomorrow', () => {
    const { h, r } = takenAhead();
    expect(failing(h, r)).toEqual([]);
    h.otherDays = {
      takenAhead: { orders: 1, cents: 1090, cashCents: 0 },
      paidEarlier: { orders: 0, cents: 0, cashCents: 0 },
    };
    expect(failing(h, r)).toEqual([]);
    h.otherDays.takenAhead.cents = 1089;
    expect(failing(h, r)).toEqual([
      'Daily close: taken ahead for later days = payments on orders not sold today',
    ]);
  });

  it("fails when an order taken ahead is counted as today's sale without being in the close", () => {
    const { h, r } = takenAhead();
    const d = h.orders.find((o) => o.id === 'D');
    if (d) d.businessDate = '2026-11-20';
    expect(failing(h, r)).toContain('Daily close: orders sold');
  });

  it('fails when sales do not equal tenders + refunds + open balances', () => {
    const { h, r } = day();
    h.close.sales.totalCents += 100;
    expect(failing(h, r)).toContain(
      'Books balance: sum of order totals = sum of tenders + refunds given back + open balances',
    );
  });

  it('counts an unpaid order as an open balance, not as a hole in the books', () => {
    const { h, r } = day();
    h.orders.push({
      ...order('D', 'ACCEPTED', 'UNPAID', 500, 50, 0),
      scheduledAt: '2026-11-21T20:00:00.000Z',
      dueCents: 550,
    });
    h.close.sales.orders += 1;
    h.close.sales.grossCents += 500;
    h.close.sales.netCents += 500;
    h.close.sales.taxCents += 50;
    h.close.sales.totalCents += 550;
    r.orders.push({ id: 'D', expect: 'ACCEPTED', done: true, source: 'STAFF' });
    expect(failing(h, r)).toEqual([]);
  });

  it('fails a ticket printed twice, a job left in the queue, or an uncertain one nobody checked', () => {
    const twice = day();
    twice.r.printer.accepted.set('j1', 2);
    expect(failing(twice.h, twice.r)).toHaveLength(1);
    const stuck = day();
    stuck.h.tickets[0]!.jobs[0]!.status = 'QUEUED';
    expect(failing(stuck.h, stuck.r)).toHaveLength(1);
    const unknown = day();
    unknown.h.tickets[0]!.jobs[0]!.status = 'UNKNOWN';
    unknown.r.printer.accepted.delete('j1');
    unknown.r.printer.maybePrinted.add('j1');
    expect(failing(unknown.h, unknown.r)).toHaveLength(1);
    unknown.h.tickets[0]!.jobs[0]!.checkedOutcome = 'PRINTED';
    expect(failing(unknown.h, unknown.r)).toEqual([]);
  });

  it('a cancel prints nothing unless the shop turned cancel tickets on (owner, note 4)', () => {
    const cancelled = {
      ticketId: 't2',
      orderId: 'A',
      stationId: 'st',
      purpose: 'PRODUCTION',
      kind: 'CANCELLED',
      stationMode: 'PAPER',
      jobs: [] as { id: string; status: string; checkedOutcome: string | null; reprintOf: null }[],
    };
    // Off (the default): the CANCELLED ticket is kept, with no print job.
    const off = day();
    off.h.tickets.push(cancelled);
    expect(failing(off.h, off.r)).toEqual([]);
    // Off, and it printed anyway: that is a cancel the owner said must not print.
    const printed = day();
    printed.h.tickets.push({
      ...cancelled,
      jobs: [{ id: 'j2', status: 'SENT', checkedOutcome: null, reprintOf: null }],
    });
    printed.r.printer.accepted.set('j2', 1);
    expect(failing(printed.h, printed.r)).toHaveLength(1);
    // On: the CANCELLED ticket prints once like any other, and one with no job fails.
    const on = day();
    on.h.cancelTicketsPrint = true;
    on.h.tickets.push(cancelled);
    expect(failing(on.h, on.r)).toHaveLength(1);
    printed.h.cancelTicketsPrint = true;
    expect(failing(printed.h, printed.r)).toEqual([]);
  });

  it('an order sent with nothing for the kitchen needs no ticket; one with food and no ticket fails (Q-78)', () => {
    // C was sent with drinks only: no ticket, and that is right.
    const drinks = day();
    drinks.h.firedOrderIds = ['A', 'C'];
    expect(failing(drinks.h, drinks.r)).toEqual([]);
    // The same order with kitchen food (garlic bread added after it was sent) and still no
    // ticket: the kitchen never heard of it.
    const food = day();
    food.h.firedOrderIds = ['A', 'C'];
    food.h.kitchenOrderIds = ['A', 'C'];
    expect(failing(food.h, food.r)).toEqual([
      'Every order sent with something for the kitchen to make has a ticket at every station',
    ]);
  });

  it('fails a hub crash that no terminal command lived through (nothing was replayed)', () => {
    const { h, r } = day();
    r.faults.heldWrites = 0;
    expect(failing(h, r)).toEqual([
      'Faults injected: printer off, a dropped print, hub crash with terminal commands held and resent, internet cut',
    ]);
  });

  it('fails an unbalanced journal, an unsettled driver, an illegal state pair and a lost order', () => {
    const { h, r } = day();
    h.journal.unbalanced = 1;
    h.shifts[0]!.cashBalanceCents = 5;
    h.orders[0]!.paymentStatus = 'UNPAID';
    r.orders.push({ id: 'lost', expect: 'COMPLETED', done: true, source: 'WEB' });
    const names = failing(h, r);
    expect(names).toContain('Ledger: every journal entry balances (debits = credits)');
    expect(names).toContain(
      'Driver settlements net to zero (hand-in = bank + cash collected, no variance)',
    );
    expect(names).toContain(
      'Every order is in a legal fulfillment and payment state, and the pair is legal',
    );
    expect(names).toContain(
      'Every order a terminal, the website or the phone agent placed is on the hub',
    );
  });
});
