/**
 * The Friday-rush pass conditions (pos-testing skill: "no order or event is lost, no ticket
 * prints twice, every payment is recorded once, and the end-of-day report balances to the
 * cent"), as checks over two independent records: what the runner did and was told (the
 * ledger), and what the hub's database and its daily close say. Pure, so each rule is unit
 * tested on its own (test/load-books.test.ts). Every check that fails fails the run. All money
 * is integer cents and is only added up here; every price and total comes from the hub.
 */

export interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

export interface HubOrder {
  id: string;
  businessDate: string | null;
  fulfillmentStatus: string;
  paymentStatus: string;
  type: string;
  scheduledAt: string | null;
  displayNumber: number | null;
  priced: boolean;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  feeCents: number;
  totalCents: number;
  /** What the hub says is still owed (GET /orders/:id/tenders). */
  dueCents: number;
}
export interface HubPayment {
  id: string;
  orderId: string;
  tenderType: string;
  amountCents: number;
  tenderedCents: number | null;
  changeCents: number | null;
  tipCents: number;
  shiftId: string | null;
  reversesPaymentId: string | null;
}
export interface TenderTotals {
  receivedCents: number;
  refundedCents: number;
  netCents: number;
  tipCents: number;
}
export interface CloseTotals {
  sales: {
    orders: number;
    grossCents: number;
    discountCents: number;
    netCents: number;
    taxCents: number;
    feeCents: number;
    totalCents: number;
    voidedOrders: number;
    voidedCents: number;
  };
  tenders: {
    cash: TenderTotals;
    credit: TenderTotals;
    online: TenderTotals;
    otherCard: TenderTotals;
    testCard: TenderTotals;
    shopNetCents: number;
    shopRefundedCents: number;
    counterCashCents: number;
    driverCashCents: number;
  };
  register: {
    movementCents: number;
    bankIssuedCents: number;
    handedInCents: number;
    cardTipsPaidCents: number;
  };
}
export interface PrintTicket {
  ticketId: string;
  orderId: string;
  stationId: string;
  /** PRODUCTION, or a scheduled order's paper (SCHEDULED_PAPER) or wall ticket (ADVANCE_NOTICE). */
  purpose: string;
  /** ORIGINAL, MODIFIED or CANCELLED (the ticket a cancel leaves). */
  kind: string;
  stationMode: string;
  jobs: { id: string; status: string; checkedOutcome: string | null; reprintOf: string | null }[];
}
export interface ShiftState {
  shiftId: string;
  status: string;
  settled: boolean;
  cashBalanceCents: number;
  varianceCents: number | null;
}

export interface HubFacts {
  businessDate: string;
  periodEnd: string;
  close: CloseTotals;
  noSaleCount: number;
  ready: boolean;
  readiness: string;
  closed: { status: number; replaySame: boolean; againCode: string };
  orders: HubOrder[];
  payments: HubPayment[];
  journal: { transactions: number; unbalanced: number; totalCents: number };
  tickets: PrintTicket[];
  /**
   * Owner's note 4 (2026-11-25): a cancel prints nothing unless the shop turned cancel tickets
   * on (`locations.settings.cancelTickets`); its CANCELLED ticket is kept with no print job.
   */
  cancelTicketsPrint: boolean;
  firedOrderIds: string[];
  /** Orders with something for the kitchen to make now (Q-78: not only drinks, salads, sides). */
  kitchenOrderIds: string[];
  stationsPerFire: number;
  duplicateNumbers: number;
  shifts: ShiftState[];
  webResults: { id: string; outcome: string; totalCents?: number }[];
  /** Q-79: the review's "taken ahead" and "paid earlier" lines, when the runner read them. */
  otherDays?: {
    takenAhead: { orders: number; cents: number; cashCents: number };
    paidEarlier: { orders: number; cents: number; cashCents: number };
  };
}

export interface RunnerFacts {
  orders: { id: string; expect: string; done: boolean; source: string }[];
  tenders: {
    orderId: string;
    paymentId: string;
    tender: string;
    amountCents: number;
    tenderedCents: number;
    changeCents: number;
  }[];
  undos: {
    orderId: string;
    paymentId: string;
    tender: string;
    amountCents: number;
    reason: string;
  }[];
  corrections: { paymentId: string; from: string; to: string; amountCents: number }[];
  refunds: { paymentId: string; tender: string; amountCents: number }[];
  driverCash: { orderId: string; shiftId: string; amountCents: number }[];
  banks: { shiftId: string; amountCents: number }[];
  handIns: { shiftId: string; amountCents: number }[];
  drawerOpeningCents: number;
  noSales: number;
  duplicates: { kind: string; same: boolean; detail: string }[];
  conflicts: { scenarios: number; told: number; resolved: number };
  web: string[];
  printer: { accepted: Map<string, number>; maybePrinted: Set<string>; refused: number };
  faults: {
    hubStarts: number;
    printerChecked: number;
    soldOutAtSend: number;
    soldOutAtOrder: number;
    outsideArea: number;
    outsideSubmitRefused: number;
    expectedSoldOutAtSend: number;
    expectedSoldOutAtOrder: number;
    expectedOutside: number;
    onlineDropped: number;
    /** Terminal writes that got no answer while the hub was down, then went through. */
    heldWrites: number;
    /** Orders the plan rings up inside the crash window. */
    expectedHeldOrders: number;
  };
  unexpected: string[];
  problems: string[];
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const SETTLED = ['PAID', 'COMPED', 'PARTIALLY_REFUNDED', 'REFUNDED'];
const FULFILLMENT = [
  'DRAFT',
  'ACCEPTED',
  'IN_PRODUCTION',
  'READY',
  'PICKED_UP',
  'SERVED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'COMPLETED',
  'CANCELLED',
];
const PAYMENT = [
  'UNPAID',
  'PARTIALLY_PAID',
  'PAID',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'COMPED',
  'DISPUTED',
];

function eq(name: string, actual: number, expected: number, what = ''): Check {
  return {
    name,
    pass: actual === expected,
    detail: `${what}${what ? ': ' : ''}hub ${String(actual)}, expected ${String(expected)}${actual === expected ? '' : ` (off by ${String(actual - expected)})`}`,
  };
}
function list(name: string, problems: string[], ok: string): Check {
  return {
    name,
    pass: problems.length === 0,
    detail:
      problems.length === 0
        ? ok
        : `${String(problems.length)}: ${problems.slice(0, 25).join('; ')}`,
  };
}

/** What the terminals and drivers recorded, per tender, as signed money in and out. */
export function runnerTenderNet(r: RunnerFacts): {
  cash: number;
  credit: number;
  counterCash: number;
  driverCash: number;
  cashReturned: number;
  creditReturned: number;
} {
  const of = (tender: string) =>
    sum(r.tenders.filter((t) => t.tender === tender).map((t) => t.amountCents)) -
    sum(r.undos.filter((u) => u.tender === tender).map((u) => u.amountCents)) -
    sum(r.refunds.filter((x) => x.tender === tender).map((x) => x.amountCents)) +
    sum(r.corrections.filter((c) => c.to === tender).map((c) => c.amountCents)) -
    sum(r.corrections.filter((c) => c.from === tender).map((c) => c.amountCents));
  const driverCash = sum(r.driverCash.map((d) => d.amountCents));
  const returned = (tender: string) =>
    sum(r.refunds.filter((x) => x.tender === tender).map((x) => x.amountCents)) +
    sum(
      r.undos
        .filter((u) => u.tender === tender && u.reason === 'MONEY_RETURNED')
        .map((u) => u.amountCents),
    );
  return {
    cash: of('CASH') + driverCash,
    credit: of('CREDIT'),
    counterCash: of('CASH'),
    driverCash,
    cashReturned: returned('CASH'),
    creditReturned: returned('CREDIT'),
  };
}

export function checkBooks(h: HubFacts, r: RunnerFacts): Check[] {
  const checks: Check[] = [];
  const byId = new Map(h.orders.map((o) => [o.id, o]));
  const today = h.orders.filter((o) => o.businessDate === h.businessDate);
  const sold = today.filter(
    (o) => o.fulfillmentStatus !== 'DRAFT' && o.fulfillmentStatus !== 'CANCELLED',
  );
  const voided = today.filter((o) => o.fulfillmentStatus === 'CANCELLED');
  const close = h.close;

  // Nothing lost, nothing doubled.
  checks.push(
    list(
      'Every order a terminal, the website or the phone agent placed is on the hub',
      r.orders.filter((o) => !byId.has(o.id)).map((o) => `${o.source} ${o.id}`),
      `${String(r.orders.length)} of ${String(r.orders.length)}`,
    ),
  );
  checks.push(
    eq('No two orders share a number on one day', h.duplicateNumbers, 0, 'duplicate numbers'),
  );
  checks.push(
    list(
      'Every order ended where its script leads (completed, cancelled, or waiting for tomorrow)',
      r.orders.flatMap((o) => {
        const hub = byId.get(o.id);
        if (!hub) return [];
        return hub.fulfillmentStatus === o.expect && o.done
          ? []
          : [
              `${o.id} is ${hub.fulfillmentStatus}/${hub.paymentStatus}, expected ${o.expect}${o.done ? '' : ' (flow did not finish)'}`,
            ];
      }),
      `${String(r.orders.length)} orders`,
    ),
  );

  // Both state machines, and the pairs they allow.
  const netPaid = (orderId: string) =>
    sum(h.payments.filter((p) => p.orderId === orderId).map((p) => p.amountCents));
  checks.push(
    list(
      'Every order is in a legal fulfillment and payment state, and the pair is legal',
      h.orders.flatMap((o) => {
        const bad: string[] = [];
        if (!FULFILLMENT.includes(o.fulfillmentStatus))
          bad.push(`${o.id} fulfillment ${o.fulfillmentStatus}`);
        if (!PAYMENT.includes(o.paymentStatus)) bad.push(`${o.id} payment ${o.paymentStatus}`);
        if (o.fulfillmentStatus === 'COMPLETED' && !SETTLED.includes(o.paymentStatus))
          bad.push(`${o.id} completed but ${o.paymentStatus}`);
        if (o.fulfillmentStatus === 'CANCELLED' && netPaid(o.id) !== 0)
          bad.push(`${o.id} cancelled still holding ${String(netPaid(o.id))} cents`);
        const open = !['COMPLETED', 'CANCELLED', 'DRAFT'].includes(o.fulfillmentStatus);
        if (
          open &&
          !(
            o.fulfillmentStatus === 'ACCEPTED' &&
            o.scheduledAt !== null &&
            o.scheduledAt >= h.periodEnd
          )
        )
          bad.push(`${o.id} left open as ${o.fulfillmentStatus}`);
        if (o.fulfillmentStatus === 'DRAFT') bad.push(`${o.id} left as a draft`);
        if (o.paymentStatus === 'PAID' && o.dueCents !== 0)
          bad.push(`${o.id} PAID but owes ${String(o.dueCents)}`);
        return bad;
      }),
      `${String(h.orders.length)} orders`,
    ),
  );

  // Payments: once each, never more than the order, exactly the order when it is done.
  const recordedPerOrder = new Map<string, number>();
  for (const t of r.tenders)
    recordedPerOrder.set(t.orderId, (recordedPerOrder.get(t.orderId) ?? 0) + 1);
  for (const d of r.driverCash)
    recordedPerOrder.set(d.orderId, (recordedPerOrder.get(d.orderId) ?? 0) + 1);
  checks.push(
    list(
      'No order paid twice: one payment row per payment taken, never more than the total',
      h.orders.flatMap((o) => {
        const rows = h.payments.filter((p) => p.orderId === o.id && p.reversesPaymentId === null);
        const bad: string[] = [];
        if (rows.length !== (recordedPerOrder.get(o.id) ?? 0))
          bad.push(
            `${o.id}: ${String(rows.length)} payments on the hub, ${String(recordedPerOrder.get(o.id) ?? 0)} taken`,
          );
        const net = netPaid(o.id);
        if (net > o.totalCents) bad.push(`${o.id}: paid ${String(net)} of ${String(o.totalCents)}`);
        if (o.fulfillmentStatus === 'COMPLETED' && net !== o.totalCents)
          bad.push(`${o.id}: completed with ${String(net)} paid of ${String(o.totalCents)}`);
        return bad;
      }),
      `${String(h.payments.length)} payment rows`,
    ),
  );
  checks.push(
    list(
      'Cash change: handed over minus change is the amount, on every counter cash payment',
      h.payments
        .filter(
          (p) => p.tenderType === 'CASH' && p.shiftId === null && p.reversesPaymentId === null,
        )
        .flatMap((p) =>
          p.tenderedCents !== null &&
          p.changeCents !== null &&
          p.tenderedCents - p.changeCents === p.amountCents
            ? []
            : [
                `${p.id}: ${String(p.tenderedCents)} - ${String(p.changeCents)} vs ${String(p.amountCents)}`,
              ],
        ),
      'every one',
    ),
  );

  // The daily close against the orders.
  const s = close.sales;
  checks.push(eq('Daily close: orders sold', s.orders, sold.length));
  checks.push(
    eq(
      'Daily close: sales total = sum of order totals',
      s.totalCents,
      sum(sold.map((o) => o.totalCents)),
      'cents',
    ),
  );
  checks.push(
    eq(
      'Daily close: tax collected = sum of per-order tax',
      s.taxCents,
      sum(sold.map((o) => o.taxCents)),
      'cents',
    ),
  );
  checks.push(
    eq(
      'Daily close: delivery fees = sum of order fees',
      s.feeCents,
      sum(sold.map((o) => o.feeCents)),
      'cents',
    ),
  );
  checks.push(
    eq(
      'Daily close: discounts = sum of order discounts',
      s.discountCents,
      sum(sold.map((o) => o.discountCents)),
      'cents',
    ),
  );
  checks.push(
    eq(
      'Daily close: gross = sum of order subtotals',
      s.grossCents,
      sum(sold.map((o) => o.subtotalCents)),
      'cents',
    ),
  );
  checks.push(
    eq('Daily close: net = gross - discounts', s.netCents, s.grossCents - s.discountCents, 'cents'),
  );
  checks.push(
    eq(
      'Daily close: total = net + tax + fees',
      s.totalCents,
      s.netCents + s.taxCents + s.feeCents,
      'cents',
    ),
  );
  checks.push(eq('Daily close: voided orders', s.voidedOrders, voided.length));

  // The books balance: what was sold is what was paid, less what was given back, plus what is owed.
  // Q-79: money taken today for an order made on a later day (no business date yet, or a
  // later one) is in today's tenders but not in today's sales: "taken ahead".
  const ahead = (orderId: string | undefined) => {
    const o = orderId === undefined ? undefined : byId.get(orderId);
    return o !== undefined && (o.businessDate === null || o.businessDate > h.businessDate);
  };
  const orderOfPayment = new Map(h.payments.map((p) => [p.id, p.orderId]));
  const refundedAhead = sum(
    r.refunds.filter((x) => ahead(orderOfPayment.get(x.paymentId))).map((x) => x.amountCents),
  );
  const takenAhead =
    sum(h.payments.filter((p) => ahead(p.orderId)).map((p) => p.amountCents)) - refundedAhead;
  const owed = sum(sold.map((o) => o.dueCents));
  const refunded = sum(r.refunds.map((x) => x.amountCents)) - refundedAhead;
  checks.push(
    eq(
      'Books balance: sum of order totals = sum of tenders + refunds given back + open balances',
      s.totalCents,
      close.tenders.shopNetCents - takenAhead + refunded + owed,
      `tenders ${String(close.tenders.shopNetCents)} - taken ahead ${String(takenAhead)} + refunds ${String(refunded)} + owed ${String(owed)}`,
    ),
  );
  if (h.otherDays !== undefined)
    checks.push(
      eq(
        'Daily close: taken ahead for later days = payments on orders not sold today',
        h.otherDays.takenAhead.cents,
        takenAhead,
        'cents',
      ),
    );
  const mine = runnerTenderNet(r);
  checks.push(
    eq(
      'Cash taken = what the counter and the drivers recorded',
      close.tenders.cash.netCents,
      mine.cash,
      'cents',
    ),
  );
  checks.push(
    eq(
      'Credit taken = what the counter recorded',
      close.tenders.credit.netCents,
      mine.credit,
      'cents',
    ),
  );
  checks.push(
    eq(
      'Counter cash = counter cash payments - undos - refunds +/- corrections',
      close.tenders.counterCashCents,
      mine.counterCash,
      'cents',
    ),
  );
  checks.push(
    eq(
      'Driver cash = what the drivers collected',
      close.tenders.driverCashCents,
      mine.driverCash,
      'cents',
    ),
  );
  checks.push(
    eq(
      'Cash given back = cash refunds + cash returned on undo',
      close.tenders.cash.refundedCents,
      mine.cashReturned,
      'cents',
    ),
  );
  checks.push(
    eq(
      'Credit given back = credit refunds + credit returned on undo',
      close.tenders.credit.refundedCents,
      mine.creditReturned,
      'cents',
    ),
  );
  checks.push(
    eq(
      'No card processing and no other tender (ADR-0014): online, reader and test card are zero',
      Math.abs(close.tenders.online.netCents) +
        Math.abs(close.tenders.otherCard.netCents) +
        Math.abs(close.tenders.testCard.netCents),
      0,
      'cents',
    ),
  );
  checks.push(
    eq(
      'Tips: none can be recorded with Cash or Credit, and none appear',
      close.tenders.cash.tipCents +
        close.tenders.credit.tipCents +
        sum(h.payments.map((p) => p.tipCents)),
      0,
      'cents',
    ),
  );
  const banks = sum(r.banks.map((b) => b.amountCents));
  const handIns = sum(r.handIns.map((b) => b.amountCents));
  checks.push(
    eq(
      'Cash expected in the drawers = opening + counter cash in - change out - refunds - banks out + hand-ins',
      close.register.movementCents,
      r.drawerOpeningCents + mine.counterCash - banks + handIns,
      `opening ${String(r.drawerOpeningCents)}, counter ${String(mine.counterCash)}, banks ${String(banks)}, hand-ins ${String(handIns)}`,
    ),
  );
  checks.push(eq('Banks issued to drivers', close.register.bankIssuedCents, banks, 'cents'));
  checks.push(eq('Cash handed in by drivers', close.register.handedInCents, handIns, 'cents'));
  checks.push(
    eq('No sale: drawer opened, no money moved, each one counted', h.noSaleCount, r.noSales),
  );

  // Drivers: every shift settled, nothing left over, hand-in = bank + collections.
  checks.push(
    list(
      'Driver settlements net to zero (hand-in = bank + cash collected, no variance)',
      h.shifts.flatMap((sh) => {
        const bad: string[] = [];
        const bank = sum(r.banks.filter((b) => b.shiftId === sh.shiftId).map((b) => b.amountCents));
        const cash = sum(
          r.driverCash.filter((d) => d.shiftId === sh.shiftId).map((d) => d.amountCents),
        );
        const inHand = sum(
          r.handIns.filter((b) => b.shiftId === sh.shiftId).map((b) => b.amountCents),
        );
        if (!sh.settled) bad.push(`${sh.shiftId} not settled`);
        if (sh.cashBalanceCents !== 0)
          bad.push(`${sh.shiftId} still holds ${String(sh.cashBalanceCents)}`);
        if ((sh.varianceCents ?? 0) !== 0)
          bad.push(`${sh.shiftId} variance ${String(sh.varianceCents)}`);
        if (inHand !== bank + cash)
          bad.push(
            `${sh.shiftId} handed in ${String(inHand)} for ${String(bank)} + ${String(cash)}`,
          );
        if (sh.status !== 'CLOSED') bad.push(`${sh.shiftId} shift ${sh.status}`);
        return bad;
      }),
      `${String(h.shifts.length)} shifts`,
    ),
  );
  checks.push({
    name: 'Ledger: every journal entry balances (debits = credits)',
    pass: h.journal.unbalanced === 0 && h.journal.totalCents === 0 && h.journal.transactions > 0,
    detail: `${String(h.journal.transactions)} entries, ${String(h.journal.unbalanced)} unbalanced, net ${String(h.journal.totalCents)} cents`,
  });

  // Printing: every fired ticket printed once, or explicitly failed or uncertain and checked.
  // A scheduled order's paper is its SCHEDULED_PAPER ticket; its kitchen ticket at the time
  // it is made prints nothing more ("one original paper ticket per routed paper station",
  // docs/specifications/SCHEDULED_ORDERS.md). A cancel's ticket prints only when the shop
  // turned cancel tickets on (owner's note 4).
  const paper = h.tickets.filter((t) => t.stationMode === 'PAPER');
  const scheduledPaper = new Set(
    paper.filter((t) => t.purpose === 'SCHEDULED_PAPER').map((t) => `${t.orderId}/${t.stationId}`),
  );
  const printProblems = paper.flatMap((t) => {
    const originals = t.jobs.filter((j) => j.reprintOf === null);
    if (t.kind === 'CANCELLED' && !h.cancelTicketsPrint)
      return originals.length === 0
        ? []
        : [`ticket ${t.ticketId} (CANCELLED) printed: a cancel prints nothing (note 4)`];
    if (t.purpose === 'PRODUCTION' && scheduledPaper.has(`${t.orderId}/${t.stationId}`))
      return originals.length === 0
        ? []
        : [`ticket ${t.ticketId} printed again after its scheduled paper`];
    if (originals.length !== 1)
      return [`ticket ${t.ticketId} (${t.purpose}) has ${String(originals.length)} jobs`];
    const j = originals[0];
    if (!j) return [];
    const times = r.printer.accepted.get(j.id) ?? 0;
    if (j.status === 'SENT')
      return times === 1 ? [] : [`job ${j.id} SENT but printed ${String(times)} times`];
    if (j.status === 'UNKNOWN')
      return j.checkedOutcome === null
        ? [`job ${j.id} UNKNOWN and never checked`]
        : times === 0 && r.printer.maybePrinted.has(j.id)
          ? []
          : [`job ${j.id} UNKNOWN printed ${String(times)} times`];
    if (j.status === 'FAILED') return times === 0 ? [] : [`job ${j.id} FAILED but printed`];
    return [`job ${j.id} still ${j.status}`];
  });
  const jobIds = new Set(paper.flatMap((t) => t.jobs.map((j) => j.id)));
  for (const [id, n] of r.printer.accepted)
    if (n > 1 && jobIds.has(id)) printProblems.push(`job ${id} printed ${String(n)} times`);
  checks.push(
    list(
      'No print job lost or doubled: every kitchen ticket has one job, printed once or explicitly failed/uncertain',
      printProblems,
      `${String(paper.length)} paper tickets`,
    ),
  );
  const ticketsByOrder = new Map<string, number>();
  for (const t of h.tickets)
    if (t.purpose === 'PRODUCTION')
      ticketsByOrder.set(t.orderId, (ticketsByOrder.get(t.orderId) ?? 0) + 1);
  // Q-78: an order of drinks, salads and sides only is ready as soon as it is sent and has no
  // ticket. One that has kitchen food, whenever it was added, must have reached every station.
  const withFood = new Set(h.kitchenOrderIds);
  const sentWithFood = h.firedOrderIds.filter((id) => withFood.has(id));
  checks.push(
    list(
      'Every order sent with something for the kitchen to make has a ticket at every station',
      sentWithFood.filter((id) => (ticketsByOrder.get(id) ?? 0) < h.stationsPerFire),
      `${String(sentWithFood.length)} orders with kitchen food; ${String(h.firedOrderIds.length - sentWithFood.length)} with nothing to make (drinks, salads, sides)`,
    ),
  );

  // The faults happened and were handled the way the rules say.
  const f = r.faults;
  checks.push({
    name: 'Faults injected: printer off, a dropped print, hub crash with terminal commands held and resent, internet cut',
    pass:
      r.printer.refused > 0 &&
      f.printerChecked >= 1 &&
      f.hubStarts === 2 &&
      f.heldWrites >= f.expectedHeldOrders &&
      f.expectedHeldOrders > 0 &&
      f.onlineDropped > 0,
    detail: `printer refused ${String(r.printer.refused)} sends, ${String(f.printerChecked)} uncertain checked, hub started ${String(f.hubStarts)} times, ${String(f.heldWrites)} terminal writes held through the crash and resent (at least ${String(f.expectedHeldOrders)} expected), website polls dropped ${String(f.onlineDropped)}`,
  });
  checks.push({
    name: 'Refusals the rules require: sold-out at send and at order, an address outside the area',
    pass:
      f.soldOutAtSend === f.expectedSoldOutAtSend &&
      f.soldOutAtOrder === f.expectedSoldOutAtOrder &&
      f.outsideArea === f.expectedOutside &&
      f.outsideSubmitRefused === f.expectedOutside,
    detail: `sold out at send ${String(f.soldOutAtSend)}/${String(f.expectedSoldOutAtSend)}, at order ${String(f.soldOutAtOrder)}/${String(f.expectedSoldOutAtOrder)}, outside ${String(f.outsideArea)}/${String(f.expectedOutside)} (Send refused ${String(f.outsideSubmitRefused)})`,
  });
  checks.push(
    list(
      'A command sent twice with the same key has one effect',
      r.duplicates.filter((d) => !d.same).map((d) => `${d.kind}: ${d.detail}`),
      `${String(r.duplicates.length)} duplicates`,
    ),
  );
  checks.push({
    name: 'Two terminals editing one order: one is told it changed, then both edits stand',
    pass:
      r.conflicts.scenarios > 0 &&
      r.conflicts.told === r.conflicts.scenarios &&
      r.conflicts.resolved === r.conflicts.scenarios,
    detail: `${String(r.conflicts.told)} of ${String(r.conflicts.scenarios)} told, ${String(r.conflicts.resolved)} resolved`,
  });
  checks.push(
    list(
      'Every website order was answered once, accepted, with the hub total',
      r.web.flatMap((id) => {
        const answers = h.webResults.filter((x) => x.id === id);
        const hub = byId.get(id);
        if (answers.length !== 1) return [`${id}: ${String(answers.length)} answers`];
        const a = answers[0];
        return a?.outcome === 'ACCEPTED' && a.totalCents === hub?.totalCents
          ? []
          : [`${id}: ${a?.outcome ?? ''} ${String(a?.totalCents)}`];
      }),
      `${String(r.web.length)} website orders`,
    ),
  );
  checks.push({
    name: 'The day closed: ready, closed once, a replay answers the same, a second close is refused',
    pass:
      h.ready &&
      h.closed.status === 201 &&
      h.closed.replaySame &&
      h.closed.againCode === 'BUSINESS_DAY_ALREADY_CLOSED',
    detail: `${h.readiness}; close ${String(h.closed.status)}, replay ${h.closed.replaySame ? 'same' : 'different'}, second close ${h.closed.againCode}`,
  });
  checks.push(list('No unexpected answer from the hub', r.unexpected, 'none'));
  checks.push(list('Every scripted step did what the rules say', r.problems, 'none'));
  return checks;
}
