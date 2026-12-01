/**
 * The Friday rush played against the hub: three counter terminals ringing orders at once,
 * the website and the phone agent, a cook on the kitchen screen, three drivers on their
 * phones with automatic assignment, a manager in the office for approvals, and the faults
 * of the plan (printer off, a dropped print, an item sold out mid-rush, the internet cut, a
 * hub crash). Every step goes through the hub's HTTP API like the apps do; what the runner
 * did is written in the Ledger, which books.ts later holds against the hub's own books.
 */
import { randomUUID } from 'node:crypto';
import { addressFor, phoneFor } from './geo';
import { line, lunchLines, simpleLine, type CartLine } from './catalogue';
import type { Api, Answer, Session } from './http';
import type { Hub } from './hub';
import type { FakeOrderingService } from './online';
import {
  OUTSIDE_CUSTOMER,
  SOLD_OUT_ITEM,
  rng,
  type OrderScript,
  type Payment,
  type RushPlan,
} from './plan';
import type { FakePrinter } from './printer';
import type { SimClock } from './sim-clock';

// ---- What the hub answers (only the fields the rush reads) ---------------------------------

export interface Quote {
  ok: boolean;
  totalCents?: number;
  subtotalCents?: number;
  taxCents?: number;
  feeCents?: number;
  discountCents?: number;
  errors?: { code: string; message: string }[];
  lines?: { lineId: string }[];
  adjustments?: { kind: string; amountCents?: number }[];
}
export interface Snapshot {
  id: string;
  revision: number;
  channel: string;
  fulfillment: { type: string; scheduledAt?: string };
  fulfillmentStatus: string;
  paymentStatus: string;
  displayNumber: number | null;
  businessDate: string | null;
  cart: { lines: CartLine[] };
  quote: Quote;
}
interface Tenders {
  payments: { paymentId: string; tender: string; amountCents: number; undone: boolean }[];
  dueCents: number;
  orderRevision: number;
}
interface TenderResult {
  paymentId: string;
  orderRevision: number;
  tender: 'CASH' | 'CREDIT';
  amountCents: number;
  changeCents: number;
  remainingCents: number;
}
interface KitchenTicket {
  id: string;
  orderId: string;
  version: number;
  kind: 'ORIGINAL' | 'MODIFIED' | 'CANCELLED';
  status: 'QUEUED' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED';
  firedAt: string;
}
interface RunDetail {
  run: {
    id: string;
    version: number;
    status: string;
    shiftId: string;
    stops: { orderId: string; position: number; deliveredAt: string | null; failure?: unknown }[];
  };
  orders: {
    id: string;
    revision: number;
    paymentStatus: string;
    totalCents: number;
    fulfillmentStatus: string;
  }[];
}
interface PlannedRun {
  shiftId: string;
  version: number;
  stops: { order: { id: string } }[];
}

// ---- What the runner did --------------------------------------------------------------------

export interface TenderFact {
  orderId: string;
  paymentId: string;
  tender: 'CASH' | 'CREDIT';
  amountCents: number;
  tenderedCents: number;
  changeCents: number;
}
export interface OrderRecord {
  script: OrderScript;
  /** The final state the plan leads to. */
  expect: 'COMPLETED' | 'CANCELLED' | 'ACCEPTED';
  /** Set when the flow finished the way it was meant to. */
  done: boolean;
  /** Re-typed from delivery to pickup (outside the area). */
  retyped: boolean;
  submitted: boolean;
  fired: boolean;
}
export class Ledger {
  readonly orders = new Map<string, OrderRecord>();
  readonly tenders: TenderFact[] = [];
  readonly undos: {
    orderId: string;
    paymentId: string;
    tender: string;
    amountCents: number;
    reason: string;
  }[] = [];
  readonly corrections: { paymentId: string; from: string; to: string; amountCents: number }[] = [];
  readonly refunds: { paymentId: string; tender: string; amountCents: number }[] = [];
  readonly driverCash: {
    orderId: string;
    shiftId: string;
    amountCents: number;
    tenderedCents: number;
  }[] = [];
  readonly banks: { shiftId: string; amountCents: number }[] = [];
  readonly handIns: { shiftId: string; amountCents: number }[] = [];
  readonly settlements: {
    shiftId: string;
    varianceCents: number;
    balanceCents: number;
    status: string;
  }[] = [];
  drawerOpeningCents = 0;
  noSales = 0;
  readonly refusals = {
    outsideArea: 0,
    outsideSubmitRefused: 0,
    soldOutAtSend: 0,
    soldOutAtOrder: 0,
  };
  readonly conflicts = { scenarios: 0, told: 0, resolved: 0 };
  readonly duplicates: { kind: string; same: boolean; detail: string }[] = [];
  readonly kitchen = { reads: 0, bumps: 0, starts: 0, recalls: 0, readies: 0, refreshes: 0 };
  readonly delivery = {
    started: 0,
    delivered: 0,
    failed: 0,
    returned: 0,
    cashCaptures: 0,
    planned: 0,
  };
  readonly print = {
    retried: 0,
    checked: 0,
    /** When the printer was switched off and back on, on the shop clock (stats.printSamples). */
    outages: [] as { from: Date; to: Date }[],
    offAt: undefined as Date | undefined,
  };
  readonly overrides: Record<string, number> = {};
  readonly web: string[] = [];
  readonly ai: string[] = [];
  readonly problems: string[] = [];
  readonly fireStarted = new Map<string, number>();
  crashAtReal = 0;
  restartedAtReal = 0;
}

export interface Sessions {
  T1: Session;
  T2: Session;
  T3: Session;
  office: Session;
  kds: Session;
  drivers: { session: Session; shiftId: string; bankCents: number }[];
}

export interface CustomerRef {
  customerId: string;
  version: number;
  phoneId: string;
  addressId: string | undefined;
}

export interface RushContext {
  api: Api;
  clock: SimClock;
  hub: Hub;
  printer: FakePrinter;
  online: FakeOrderingService;
  plan: RushPlan;
  sessions: Sessions;
  customers: CustomerRef[];
  ledger: Ledger;
  /** Shop ms at minute 0 of the plan. */
  startMs: number;
  managerPin: string;
  aiKey: string;
  soldOut: boolean;
  /** True once every order flow has finished; the actors then wind down. */
  ordersDone: boolean;
  log: (line: string) => void;
  onRestart: () => Promise<void>;
}

const sleepReal = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until the plan's minute `m` on the shop clock. */
export async function untilMinute(ctx: RushContext, m: number): Promise<void> {
  const at = ctx.startMs + m * 60_000;
  while (ctx.clock.nowMs() < at) await sleepReal(Math.min(500, ctx.clock.wallMsUntil(at) + 1));
}
/** Wait `m` shop minutes. */
export async function shopMinutes(ctx: RushContext, m: number): Promise<void> {
  const at = ctx.clock.nowMs() + m * 60_000;
  while (ctx.clock.nowMs() < at) await sleepReal(Math.min(500, ctx.clock.wallMsUntil(at) + 1));
}
const minuteNow = (ctx: RushContext) => (ctx.clock.nowMs() - ctx.startMs) / 60_000;

function problem(ctx: RushContext, text: string): void {
  ctx.ledger.problems.push(`[minute ${minuteNow(ctx).toFixed(1)}] ${text}`);
}

// ---- Small API helpers ------------------------------------------------------------------------

async function getOrder(
  ctx: RushContext,
  id: string,
  s: Session = ctx.sessions.office,
): Promise<Snapshot> {
  return (await ctx.api.call<Snapshot>(s, 'GET', `/orders/${id}`)).body;
}

async function revise(
  ctx: RushContext,
  s: Session,
  order: Snapshot,
  events: unknown[],
  extra: { overrideId?: string; expect?: number[]; key?: string } = {},
): Promise<Answer<Snapshot>> {
  return ctx.api.call<Snapshot>(s, 'POST', `/orders/${order.id}/revise`, {
    body: {
      expectedRevision: order.revision,
      events,
      ...(extra.overrideId === undefined ? {} : { overrideId: extra.overrideId }),
    },
    ...(extra.key === undefined ? {} : { key: extra.key }),
    expect: extra.expect ?? [200],
  });
}

async function step(
  ctx: RushContext,
  s: Session,
  order: Snapshot,
  action: string,
  metric?: string,
): Promise<Snapshot> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await ctx.api.call<Snapshot>(s, 'POST', `/orders/${order.id}/fulfillment`, {
      body: { expectedRevision: order.revision, action },
      ...(metric === undefined ? {} : { metric }),
      expect: [200, 409],
    });
    if (res.status === 200) return res.body;
    // Someone else changed the order a moment ago (the cook, a driver): read it and go again.
    if (res.body.error?.code !== 'ORDER_REVISION_CONFLICT') {
      problem(ctx, `${action} on order ${order.id} refused: ${res.body.error?.code ?? ''}`);
      return order;
    }
    order = await getOrder(ctx, order.id);
  }
  problem(ctx, `${action} on order ${order.id} kept conflicting`);
  return order;
}

/** A manager's PIN on this terminal, for exactly the change the hub named. */
async function managerApproval(
  ctx: RushContext,
  s: Session,
  permission: string,
  refusal: Answer<unknown>,
  reason: string,
): Promise<string | undefined> {
  const challenge = refusal.body.error?.details?.['challenge'];
  if (refusal.status !== 403 || typeof challenge !== 'string') {
    problem(
      ctx,
      `expected a manager-approval refusal for ${permission}, got ${String(refusal.status)}`,
    );
    return undefined;
  }
  const res = await ctx.api.call<{ overrideId: string }>(s, 'POST', '/auth/override', {
    body: { pin: ctx.managerPin, permission, reason, challenge },
    expect: [200, 201],
  });
  ctx.ledger.overrides[permission] = (ctx.ledger.overrides[permission] ?? 0) + 1;
  return res.body.overrideId;
}

async function tenders(ctx: RushContext, s: Session, orderId: string): Promise<Tenders> {
  return (await ctx.api.call<Tenders>(s, 'GET', `/orders/${orderId}/tenders`)).body;
}

/** Cash handed over: the next whole $10 above the amount (so there is change), or exact. */
function handedOver(amountCents: number, exact: boolean): number {
  return exact ? amountCents : (Math.floor(amountCents / 1000) + 1) * 1000;
}

async function recordTender(
  ctx: RushContext,
  s: Session,
  orderId: string,
  tender: 'CASH' | 'CREDIT',
  part: number | undefined,
  options: { exactCash?: boolean; duplicate?: boolean } = {},
): Promise<TenderResult | undefined> {
  const due = await tenders(ctx, s, orderId);
  if (due.dueCents <= 0) {
    problem(ctx, `order ${orderId} owed nothing when payment was taken`);
    return undefined;
  }
  const amountCents = part ?? due.dueCents;
  const tenderedCents =
    tender === 'CASH' ? handedOver(amountCents, options.exactCash === true) : undefined;
  const body = {
    orderId,
    expectedRevision: due.orderRevision,
    tender,
    amountCents,
    ...(part === undefined ? {} : { dueCents: due.dueCents }),
    ...(tenderedCents === undefined ? {} : { tenderedCents }),
  };
  const key = randomUUID();
  const send = () =>
    ctx.api.call<TenderResult>(s, 'POST', '/tenders', {
      body,
      key,
      metric: 'payment',
      expect: [201],
    });
  let res: Answer<TenderResult>;
  if (options.duplicate === true) {
    // The same press sent twice at once (a double tap, a retried request): one payment.
    const [a, b] = await Promise.all([send(), send()]);
    res = a;
    ctx.ledger.duplicates.push({
      kind: 'payment sent twice with one key',
      same: a.status === 201 && b.status === 201 && a.body.paymentId === b.body.paymentId,
      detail: `${String(a.status)}/${String(b.status)} ${a.body.paymentId}/${b.body.paymentId}`,
    });
  } else res = await send();
  if (res.status !== 201) return undefined;
  const r = res.body;
  ctx.ledger.tenders.push({
    orderId,
    paymentId: r.paymentId,
    tender,
    amountCents: r.amountCents,
    tenderedCents: tenderedCents ?? r.amountCents,
    changeCents: r.changeCents,
  });
  if (tender === 'CASH' && r.changeCents !== (tenderedCents ?? 0) - r.amountCents)
    problem(
      ctx,
      `change on ${orderId} was ${String(r.changeCents)} for ${String(tenderedCents)} handed over`,
    );
  return r;
}

/** Take the payment the plan says, for whatever the hub says is due. */
async function pay(ctx: RushContext, s: Session, o: OrderScript, orderId: string): Promise<void> {
  const duplicate = o.specials.includes('DUPLICATE_TENDER');
  const p: Payment = o.payment;
  if (p === 'NONE' || p === 'DRIVER_CASH') return;
  if (p === 'CASH_CHANGE' || p === 'CASH_EXACT') {
    await recordTender(ctx, s, orderId, 'CASH', undefined, {
      exactCash: p === 'CASH_EXACT',
      duplicate,
    });
    return;
  }
  if (p === 'SPLIT_CREDIT_CASH' || p === 'SPLIT_TWO_CREDIT') {
    const due = await tenders(ctx, s, orderId);
    const first = Math.max(1, Math.floor(due.dueCents / (p === 'SPLIT_TWO_CREDIT' ? 3 : 2)));
    await recordTender(ctx, s, orderId, 'CREDIT', first);
    await recordTender(ctx, s, orderId, p === 'SPLIT_TWO_CREDIT' ? 'CREDIT' : 'CASH', undefined);
    return;
  }
  if (p === 'UNDO_THEN_CREDIT') {
    const wrong = await recordTender(ctx, s, orderId, 'CASH', undefined, { exactCash: true });
    if (!wrong) return;
    const body = {
      paymentId: wrong.paymentId,
      orderId,
      expectedRevision: wrong.orderRevision,
      reason: 'WRONG_BUTTON',
      note: 'Pressed Cash for a card',
    };
    // A cashier may not undo a payment alone: the hub asks for a manager's PIN.
    const refused = await ctx.api.call(s, 'POST', '/tenders/undo', { body, expect: [403] });
    const overrideId = await managerApproval(ctx, s, 'REFUND', refused, 'Wrong button');
    if (overrideId === undefined) return;
    const undone = await ctx.api.call<{ amountCents: number }>(s, 'POST', '/tenders/undo', {
      body: { ...body, overrideId },
      expect: [201],
    });
    if (undone.status === 201)
      ctx.ledger.undos.push({
        orderId,
        paymentId: wrong.paymentId,
        tender: 'CASH',
        amountCents: undone.body.amountCents,
        reason: 'WRONG_BUTTON',
      });
    await recordTender(ctx, s, orderId, 'CREDIT', undefined);
    return;
  }
  // CREDIT, and the ones changed after the order is done.
  const tender = p === 'PAID_THEN_PART_REFUND' ? 'CASH' : 'CREDIT';
  await recordTender(ctx, s, orderId, tender, undefined, { duplicate });
}

/** After the order is done: a correction or a refund recorded by the manager. */
async function afterDone(ctx: RushContext, o: OrderScript, orderId: string): Promise<void> {
  const office = ctx.sessions.office;
  if (o.payment === 'CREDIT_CORRECTED_TO_CASH') {
    const fact = ctx.ledger.tenders.find((t) => t.orderId === orderId && t.tender === 'CREDIT');
    const order = await getOrder(ctx, orderId);
    if (!fact) return;
    const res = await ctx.api.call<{ amountCents: number }>(office, 'POST', '/tenders/correct', {
      body: {
        paymentId: fact.paymentId,
        orderId,
        expectedRevision: order.revision,
        tender: 'CASH',
        reason: 'Customer paid cash; Credit was pressed',
      },
      expect: [201],
    });
    if (res.status === 201)
      ctx.ledger.corrections.push({
        paymentId: fact.paymentId,
        from: 'CREDIT',
        to: 'CASH',
        amountCents: res.body.amountCents,
      });
  }
  if (o.payment === 'PAID_THEN_PART_REFUND' || o.payment === 'PAID_THEN_FULL_REFUND') {
    const fact = ctx.ledger.tenders.find((t) => t.orderId === orderId);
    const order = await getOrder(ctx, orderId);
    if (!fact) return;
    const amountCents =
      o.payment === 'PAID_THEN_FULL_REFUND' ? fact.amountCents : Math.min(500, fact.amountCents);
    const res = await ctx.api.call<{ amountCents: number }>(office, 'POST', '/tenders/refund', {
      body: {
        paymentId: fact.paymentId,
        orderId,
        expectedRevision: order.revision,
        amountCents,
        reason:
          o.payment === 'PAID_THEN_FULL_REFUND'
            ? 'Order was wrong; money back'
            : 'Cold pizza; part back',
      },
      expect: [201],
    });
    if (res.status === 201)
      ctx.ledger.refunds.push({ paymentId: fact.paymentId, tender: fact.tender, amountCents });
  }
}

// ---- Orders -------------------------------------------------------------------------------------

function cartFor(o: OrderScript): { lines: CartLine[]; couponCodes: string[] } {
  const lines = o.lines.map((kind, i) => line(kind, `l${String(i + 1)}`));
  if (o.lunch) lines.push(...lunchLines(`lunch${String(o.n)}`));
  return { lines, couponCodes: o.coupon === undefined ? [] : [o.coupon] };
}

const terminalsOtherThan = (ctx: RushContext, t: OrderScript['terminal']): Session =>
  t === 'T1' ? ctx.sessions.T2 : t === 'T2' ? ctx.sessions.T3 : ctx.sessions.T1;

/** Poll until the order reaches one of the states (or give up after `maxMinutes`). */
async function waitFor(
  ctx: RushContext,
  id: string,
  states: string[],
  maxMinutes: number,
): Promise<Snapshot | undefined> {
  const until = ctx.clock.nowMs() + maxMinutes * 60_000;
  while (ctx.clock.nowMs() < until) {
    const order = await getOrder(ctx, id);
    if (states.includes(order.fulfillmentStatus)) return order;
    await shopMinutes(ctx, 0.5);
  }
  return undefined;
}

/** One staff-rung order, start to finish, the way the POS sends it. */
export async function staffOrder(ctx: RushContext, o: OrderScript): Promise<void> {
  await untilMinute(ctx, o.at);
  const s = ctx.sessions[o.terminal];
  const api = ctx.api;
  const customer = ctx.customers[o.customer];
  if (!customer) throw new Error(`no customer ${String(o.customer)}`);
  const cart = cartFor(o);
  const scheduledAt =
    o.scheduled === undefined
      ? undefined
      : new Date(
          o.scheduled === 'TOMORROW'
            ? ctx.startMs + 24 * 3_600_000 - 2 * 3_600_000
            : ctx.clock.nowMs() + o.scheduled * 60_000,
        ).toISOString();
  const fulfillment = {
    type: o.type,
    ...(scheduledAt === undefined ? {} : { scheduledAt }),
    ...(o.type === 'DINE_IN' ? { tableNumber: String(1 + (o.n % 12)) } : {}),
  };
  const record: OrderRecord = {
    script: o,
    expect:
      o.specials.includes('DRAFT_DISCARDED') ||
      o.specials.includes('CANCEL_BEFORE_PAY') ||
      o.specials.includes('CANCEL_AFTER_PAY') ||
      o.specials.includes('FAILED_DELIVERY')
        ? 'CANCELLED'
        : o.scheduled === 'TOMORROW'
          ? 'ACCEPTED'
          : 'COMPLETED',
    done: false,
    retyped: false,
    submitted: false,
    fired: false,
  };
  // The POS reads the menu and prices the cart as it is built (the hub's quote). With the hub
  // away it rings the order from the menu it holds and keeps the order itself as a command
  // (a device-chosen id), sent again with the same key until the hub answers.
  if (!o.specials.includes('DURING_RESTART')) {
    await api.call(s, 'GET', '/menu', { metric: 'menu' });
    await api.call(s, 'POST', '/orders/quote', {
      body: {
        cart,
        context: { at: ctx.clock.nowIso(), channel: o.channel, fulfillmentType: o.type },
      },
      metric: 'quote',
      expect: [200],
    });
  }
  const id = randomUUID();
  ctx.ledger.orders.set(id, record);
  const createKey = randomUUID();
  const createBody = {
    id,
    channel: o.channel,
    fulfillment,
    cart,
    customer: {
      customerId: customer.customerId,
      customerVersion: customer.version,
      phoneId: customer.phoneId,
      ...(o.type === 'DELIVERY' && customer.addressId !== undefined
        ? { addressId: customer.addressId }
        : {}),
    },
  };
  const soldOutTry = o.specials.includes('SOLD_OUT_AT_ORDER');
  let created = await api.call<Snapshot>(s, 'POST', '/orders', {
    body: createBody,
    key: createKey,
    metric: 'create',
    expect: soldOutTry ? [201, 409, 422] : [201],
  });
  // Rung up with an item sold out on the menu since: the hub refuses the order as it
  // stands; the cashier takes the item off and starts it again.
  if (soldOutTry && created.status !== 201) {
    ctx.ledger.refusals.soldOutAtOrder += 1;
    createBody.cart = { ...cart, lines: cart.lines.filter((l) => l.itemId !== SOLD_OUT_ITEM) };
    created = await api.call<Snapshot>(s, 'POST', '/orders', {
      body: createBody,
      metric: 'create',
      expect: [201],
    });
  }
  if (created.status !== 201) return;
  let order = created.body;
  if (o.specials.includes('DUPLICATE_CREATE')) {
    const again = await api.call<Snapshot>(s, 'POST', '/orders', {
      body: createBody,
      key: createKey,
      expect: [201],
    });
    ctx.ledger.duplicates.push({
      kind: 'new order sent twice with one key',
      same: again.status === 201 && again.body.id === id && again.body.revision === order.revision,
      detail: `${String(again.status)} revision ${String(again.body.revision)}`,
    });
  }

  // An item sold out since the menu the terminal had: the hub refuses to price it.
  if (soldOutTry && created.body.cart.lines.some((l) => l.itemId === SOLD_OUT_ITEM)) {
    const wings = order.cart.lines.filter((l) => l.itemId === SOLD_OUT_ITEM);
    if (!order.quote.ok && wings.length > 0) {
      ctx.ledger.refusals.soldOutAtOrder += 1;
      order = (
        await revise(
          ctx,
          s,
          order,
          wings.map((w) => ({ type: 'LineVoided', lineId: w.lineId, reason: 'Sold out' })),
        )
      ).body;
    } else
      problem(ctx, `order ${id}: a sold-out item was priced (quote ok ${String(order.quote.ok)})`);
  }
  // An address outside the delivery area: refused, then taken as a pickup (the rules).
  if (o.specials.includes('OUTSIDE_AREA') && o.customer === OUTSIDE_CUSTOMER) {
    const code = order.quote.errors?.[0]?.code;
    if (!order.quote.ok && code === 'OUT_OF_ZONE') ctx.ledger.refusals.outsideArea += 1;
    else problem(ctx, `order ${id}: an address outside the area was not refused (${String(code)})`);
    const tried = await api.call<Snapshot>(s, 'POST', `/orders/${id}/submit`, {
      body: { expectedRevision: order.revision },
      expect: [409, 422],
    });
    if (tried.status === 409 || tried.status === 422) ctx.ledger.refusals.outsideSubmitRefused += 1;
    order = (
      await revise(ctx, s, order, [{ type: 'FulfillmentSet', fulfillment: { type: 'PICKUP' } }])
    ).body;
    record.retyped = true;
    if (!order.quote.ok) problem(ctx, `order ${id}: still not priced as a pickup`);
  }
  if (o.specials.includes('DRAFT_DISCARDED')) {
    const res = await api.call<Snapshot>(s, 'POST', `/orders/${id}/cancel`, {
      body: { expectedRevision: order.revision, reason: 'Customer changed their mind' },
      expect: [200],
    });
    record.done = res.body.fulfillmentStatus === 'CANCELLED';
    return;
  }
  if (!order.quote.ok) {
    problem(ctx, `order ${id} not priced: ${JSON.stringify(order.quote.errors ?? [])}`);
    return;
  }
  if (o.lunch && !(order.quote.adjustments ?? []).some((a) => a.kind === 'COMBO'))
    problem(ctx, `order ${id}: the lunch special was not priced as a combo`);

  // Rung up before wings sold out, sent after: the hub refuses it at Send, by name.
  if (o.specials.includes('SOLD_OUT_AT_SEND')) {
    while (!ctx.soldOut) await shopMinutes(ctx, 0.25);
    const tried = await api.call<Snapshot>(s, 'POST', `/orders/${id}/submit`, {
      body: { expectedRevision: order.revision },
      expect: [409, 422],
    });
    if (tried.status === 409 || tried.status === 422) ctx.ledger.refusals.soldOutAtSend += 1;
    const wings = order.cart.lines.filter((l) => l.itemId === SOLD_OUT_ITEM);
    if (wings.length > 0)
      order = (
        await revise(
          ctx,
          s,
          order,
          wings.map((w) => ({ type: 'LineVoided', lineId: w.lineId, reason: 'Sold out' })),
        )
      ).body;
  }

  // Two terminals change the same open order at once (a phone order T1 is ringing that T2
  // opens): one is told it changed, reads it again and makes its change; both stand.
  if (o.specials.includes('TWO_TERMINALS')) {
    ctx.ledger.conflicts.scenarios += 1;
    const other = terminalsOtherThan(ctx, o.terminal);
    const seen = order;
    const edits = [
      { who: s, event: { type: 'LineAdded', line: line('SODA', 'twoA') } },
      { who: other, event: { type: 'LineAdded', line: line('BREADSTICKS', 'twoB') } },
    ];
    const answers = await Promise.all(
      edits.map((e) => revise(ctx, e.who, seen, [e.event], { expect: [200, 409] })),
    );
    const codes = answers.map((a) => a.status).sort();
    if (codes[0] === 200 && codes[1] === 409) {
      ctx.ledger.conflicts.told += 1;
      const loser = answers.findIndex((a) => a.status === 409);
      const edit = edits[loser];
      if (edit && answers[loser]?.body.error?.code === 'ORDER_REVISION_CONFLICT') {
        const fresh = await getOrder(ctx, id, edit.who);
        const retried = await revise(ctx, edit.who, fresh, [edit.event]);
        const has = retried.body.cart.lines.map((l) => l.lineId);
        if (retried.status === 200 && has.includes('twoA') && has.includes('twoB'))
          ctx.ledger.conflicts.resolved += 1;
      }
    } else problem(ctx, `order ${id}: two terminals editing at once answered ${codes.join(',')}`);
    order = await getOrder(ctx, id, s);
  }

  const submitKey = randomUUID();
  const submitted = await api.call<Snapshot>(s, 'POST', `/orders/${id}/submit`, {
    body: { expectedRevision: order.revision },
    key: submitKey,
    metric: 'submit',
    expect: [200],
  });
  if (submitted.status !== 200) return;
  record.submitted = true;
  if (o.specials.includes('DUPLICATE_SUBMIT')) {
    const again = await api.call<Snapshot>(s, 'POST', `/orders/${id}/submit`, {
      body: { expectedRevision: order.revision },
      key: submitKey,
      expect: [200],
    });
    ctx.ledger.duplicates.push({
      kind: 'Send pressed twice with one key',
      same:
        again.status === 200 &&
        again.body.displayNumber === submitted.body.displayNumber &&
        again.body.revision === submitted.body.revision,
      detail: `#${String(submitted.body.displayNumber)} and #${String(again.body.displayNumber)}`,
    });
  }
  if (o.payWhen === 'AT_ORDER') await pay(ctx, s, o, id);
  if (o.scheduled === 'TOMORROW') {
    record.done = true;
    return;
  }
  if (o.scheduled === undefined) {
    order = await getOrder(ctx, id, s);
    ctx.ledger.fireStarted.set(`${id}/${String(order.revision + 1)}`, performance.now());
    order = await step(ctx, s, order, 'FIRE', 'fire');
    record.fired = order.fulfillmentStatus === 'IN_PRODUCTION';
  }

  // Paid at the counter, then cancelled by the manager, and the money handed back. Owner's
  // note 5 (2026-11-25, Q-113 to Q-126): an order cancelled before it left the shop has its
  // counter Cash and Credit records taken back by the hub itself, as money given back, right
  // after the cancel. The runner checks that it happened (the payment is undone, for its whole
  // amount) and that undoing it again by hand is refused, so the cash goes back once.
  if (o.specials.includes('CANCEL_AFTER_PAY')) {
    await shopMinutes(ctx, 1);
    order = await getOrder(ctx, id);
    const office = ctx.sessions.office;
    const cancelled = await api.call<Snapshot>(office, 'POST', `/orders/${id}/cancel`, {
      body: { expectedRevision: order.revision, reason: 'Customer left before it was made' },
      expect: [200],
    });
    const fact = ctx.ledger.tenders.find((t) => t.orderId === id);
    if (cancelled.status === 200 && fact) {
      const after = await tenders(ctx, office, id);
      const payment = after.payments.find((p) => p.paymentId === fact.paymentId);
      if (payment?.undone !== true || payment.amountCents !== fact.amountCents)
        problem(
          ctx,
          `cancelled order ${id}: its ${fact.tender} payment was not taken back by the hub (note 5)`,
        );
      else
        ctx.ledger.undos.push({
          orderId: id,
          paymentId: fact.paymentId,
          tender: fact.tender,
          amountCents: payment.amountCents,
          reason: 'MONEY_RETURNED',
        });
      const again = await api.call(office, 'POST', '/tenders/undo', {
        body: {
          paymentId: fact.paymentId,
          orderId: id,
          expectedRevision: after.orderRevision,
          reason: 'MONEY_RETURNED',
          note: 'Cash handed back',
        },
        expect: [409],
      });
      if (again.body.error?.code !== 'TENDER_ALREADY_UNDONE')
        problem(
          ctx,
          `cancelled order ${id}: a second undo answered ${String(again.status)} ${again.body.error?.code ?? ''}, not TENDER_ALREADY_UNDONE`,
        );
    }
    record.done = (await getOrder(ctx, id)).fulfillmentStatus === 'CANCELLED';
    return;
  }
  if (o.specials.includes('CANCEL_BEFORE_PAY')) {
    await shopMinutes(ctx, 1);
    order = await getOrder(ctx, id, s);
    const body = { expectedRevision: order.revision, reason: 'Customer cancelled by phone' };
    const refused = await api.call(s, 'POST', `/orders/${id}/cancel`, { body, expect: [403] });
    const overrideId = await managerApproval(ctx, s, 'ORDER_CANCEL', refused, 'Customer cancelled');
    if (overrideId !== undefined) {
      const res = await api.call<Snapshot>(s, 'POST', `/orders/${id}/cancel`, {
        body: { ...body, overrideId },
        expect: [200],
      });
      record.done = res.body.fulfillmentStatus === 'CANCELLED';
    }
    return;
  }
  // A sent order changed (Q-73), then the kitchen gets a changed ticket it must read before
  // bumping. Owner's note 11 (2026-11-25): while no payment is recorded on the order the
  // cashier changes it alone; once one is, a line change needs a manager. Which one is the
  // plan's (paid when ordered or not), so a hub that asked for the wrong one fails the run.
  // Unpaid: a garlic bread is added. Paid: the hub refuses any change to the total of an order
  // with a payment on it until the payment is adjusted (ORDER_PAYMENT_ADJUSTMENT_REQUIRED,
  // packages/database/src/orders/store.ts), so the paid one gets a cook's note on a line.
  if (o.specials.includes('EDIT_AFTER_SEND')) {
    await shopMinutes(ctx, 1.5);
    order = await getOrder(ctx, id, s);
    if (o.payWhen === 'LATER')
      await revise(ctx, s, order, [{ type: 'LineAdded', line: line('GARLIC_BREAD', 'added1') }]);
    else {
      // A line of its own (not one of a lunch special's items), as a cashier would pick.
      const first = order.cart.lines.find((l) => l.combo === undefined);
      if (!first) problem(ctx, `order ${id} has no line to change`);
      else {
        const events = [
          {
            type: 'LineChanged',
            lineId: first.lineId,
            line: { ...first, note: 'Well done' },
          },
        ];
        const refused = await revise(ctx, s, order, events, { expect: [403] });
        const overrideId = await managerApproval(
          ctx,
          s,
          'ORDER_EDIT_SENT',
          refused,
          'Change a sent order',
        );
        if (overrideId !== undefined) await revise(ctx, s, order, events, { overrideId });
      }
    }
  }
  if (o.specials.includes('VOID_AFTER_SEND')) {
    await shopMinutes(ctx, 1);
    order = await getOrder(ctx, id, s);
    // The line the plan added for this (a lunch special's own items cannot go alone).
    const last = order.cart.lines.find((l) => l.lineId === `l${String(o.lines.length)}`);
    if (last) {
      const events = [
        { type: 'LineVoided', lineId: last.lineId, reason: 'Customer did not want it' },
      ];
      const refused = await revise(ctx, s, order, events, { expect: [403] });
      const overrideId = await managerApproval(
        ctx,
        s,
        'ORDER_VOID_SENT',
        refused,
        'Void after send',
      );
      if (overrideId !== undefined) await revise(ctx, s, order, events, { overrideId });
    }
  }
  if (o.type === 'DELIVERY' && !record.retyped) {
    // The drivers take it from here (automatic assignment); the office completes it.
    const final = await waitFor(ctx, id, ['COMPLETED', 'CANCELLED'], 240);
    record.done = final?.fulfillmentStatus === record.expect;
    if (!final) problem(ctx, `delivery ${id} never finished`);
    return;
  }
  const ready = await waitFor(ctx, id, ['READY'], 240);
  if (!ready) {
    problem(ctx, `order ${id} never came out of the kitchen`);
    return;
  }
  order = ready;
  if (o.type === 'DINE_IN') await step(ctx, s, order, 'SERVED');
  await shopMinutes(ctx, o.linger);
  if (o.payWhen === 'LATER') await pay(ctx, s, o, id);
  order = await getOrder(ctx, id, s);
  if (o.type !== 'DINE_IN') order = await step(ctx, s, order, 'PICKED_UP');
  order = await step(ctx, s, order, 'COMPLETED');
  if (order.fulfillmentStatus === 'COMPLETED') await afterDone(ctx, o, id);
  record.done = order.fulfillmentStatus === 'COMPLETED';
}

/** A website order: the customer orders online, the hub takes it in, a cashier sends it. */
export async function webOrder(ctx: RushContext, o: OrderScript): Promise<void> {
  await untilMinute(ctx, o.at);
  const id = randomUUID();
  const record: OrderRecord = {
    script: o,
    expect: 'COMPLETED',
    done: false,
    retyped: false,
    submitted: false,
    fired: false,
  };
  ctx.ledger.orders.set(id, record);
  ctx.ledger.web.push(id);
  ctx.online.add({
    id,
    receivedAt: ctx.clock.nowIso(),
    status: 'RECEIVED',
    menuVersionId: randomUUID(),
    quotedTotalCents: 1_000_000,
    request: {
      cart: {
        lines: o.lines.map((k) => simpleLine(k)),
        couponCodes: [],
        declinedComplimentary: [],
      },
      fulfillment: { type: 'PICKUP' },
      customer: { name: `Web guest ${String(o.n)}`, phone: phoneFor(o.customer) },
      payment: 'AT_PICKUP',
      expectedTotalCents: 1,
    },
  });
  await sendIntegrationDraft(ctx, o, id, record);
}

/** A phone-agent order: the agent calls the hub's API with its key; a cashier sends it. */
export async function aiOrder(ctx: RushContext, o: OrderScript): Promise<void> {
  await untilMinute(ctx, o.at);
  const external = `call-${String(o.n)}-${randomUUID().slice(0, 8)}`;
  const res = await ctx.api.call<{ orderId: string }>(
    undefined,
    'POST',
    '/integrations/ai-orders',
    {
      apiKey: ctx.aiKey,
      key: external,
      body: {
        externalOrderId: external,
        caller: { name: `Caller ${String(o.n)}`, phone: phoneFor(o.customer) },
        fulfillment: { type: 'PICKUP' },
        cart: {
          lines: o.lines.map((k) => {
            const l = simpleLine(k);
            return {
              itemId: l.itemId,
              variantId: l.variantId,
              quantity: l.quantity,
              modifiers: l.modifiers,
            };
          }),
        },
      },
      expect: [201],
    },
  );
  if (res.status !== 201) return;
  const id = res.body.orderId;
  const record: OrderRecord = {
    script: o,
    expect: 'COMPLETED',
    done: false,
    retyped: false,
    submitted: false,
    fired: false,
  };
  ctx.ledger.orders.set(id, record);
  ctx.ledger.ai.push(id);
  await sendIntegrationDraft(ctx, o, id, record);
}

async function sendIntegrationDraft(
  ctx: RushContext,
  o: OrderScript,
  id: string,
  record: OrderRecord,
): Promise<void> {
  const s = ctx.sessions[o.terminal];
  // The cashier sees it on the open-orders list and sends it.
  let order: Snapshot | undefined;
  const until = ctx.clock.nowMs() + 60 * 60_000;
  while (ctx.clock.nowMs() < until) {
    const res = await ctx.api.call<Snapshot>(s, 'GET', `/orders/${id}`, { expect: [200, 404] });
    if (res.status === 200) {
      order = res.body;
      break;
    }
    await shopMinutes(ctx, 0.5);
  }
  if (!order) {
    problem(ctx, `${o.source} order ${id} never reached the hub`);
    return;
  }
  if (!order.quote.ok) {
    problem(ctx, `${o.source} order ${id} not priced: ${JSON.stringify(order.quote.errors ?? [])}`);
    return;
  }
  const submitted = await ctx.api.call<Snapshot>(s, 'POST', `/orders/${id}/submit`, {
    body: { expectedRevision: order.revision },
    metric: 'submit',
    expect: [200],
  });
  if (submitted.status !== 200) return;
  record.submitted = true;
  order = submitted.body;
  ctx.ledger.fireStarted.set(`${id}/${String(order.revision + 1)}`, performance.now());
  order = await step(ctx, s, order, 'FIRE', 'fire');
  record.fired = order.fulfillmentStatus === 'IN_PRODUCTION';
  const ready = await waitFor(ctx, id, ['READY'], 240);
  if (!ready) {
    problem(ctx, `${o.source} order ${id} never came out of the kitchen`);
    return;
  }
  await shopMinutes(ctx, o.linger);
  await pay(ctx, s, o, id);
  order = await step(ctx, s, await getOrder(ctx, id, s), 'PICKED_UP');
  order = await step(ctx, s, order, 'COMPLETED');
  record.done = order.fulfillmentStatus === 'COMPLETED';
}

// ---- The kitchen ------------------------------------------------------------------------------

/** The cook on the kitchen screen: makes each ticket in 6 to 11 minutes, bumps it, calls it ready. */
export async function kitchen(ctx: RushContext, kdsStationId: string): Promise<void> {
  const cook = ctx.sessions.kds;
  const waitingReady = new Set<string>();
  const recalled = new Set<string>();
  const makeMinutes = (orderId: string) =>
    6 + (parseInt(orderId.replace(/-/g, '').slice(-4), 16) % 6);
  const specialFor = (orderId: string) => ctx.ledger.orders.get(orderId)?.script.specials ?? [];
  while (!ctx.ordersDone) {
    const queue = await ctx.api.call<{ tickets?: KitchenTicket[] }>(
      cook,
      'GET',
      `/kitchen/tickets?station=${kdsStationId}`,
      { metric: 'kitchen' },
    );
    ctx.ledger.kitchen.reads += 1;
    const now = ctx.clock.nowMs();
    for (const t of queue.body.tickets ?? []) {
      if (t.status === 'DONE' || t.status === 'CANCELLED') continue;
      const due =
        Date.parse(t.firedAt) + (t.kind === 'CANCELLED' ? 0 : makeMinutes(t.orderId) * 60_000);
      if (now < due) continue;
      let version = t.version;
      const act = async (action: 'START' | 'BUMP' | 'RECALL', key = randomUUID()) => {
        const res = await ctx.api.call<{ version: number; status: string }>(
          cook,
          'POST',
          '/kitchen/events',
          {
            body: { ticketId: t.id, expectedVersion: version, action },
            key,
            expect: [200, 409],
          },
        );
        if (res.status === 409) {
          ctx.ledger.kitchen.refreshes += 1;
          return false;
        }
        version = res.body.version;
        return true;
      };
      // A changed order is read first ("Got it"), then bumped (R-08).
      if (t.kind === 'MODIFIED' && t.status === 'QUEUED') {
        if (!(await act('START'))) continue;
        ctx.ledger.kitchen.starts += 1;
      }
      const key = randomUUID();
      const before = version;
      if (!(await act('BUMP', key))) continue;
      ctx.ledger.kitchen.bumps += 1;
      if (specialFor(t.orderId).includes('DUPLICATE_BUMP')) {
        const again = await ctx.api.call<{ version: number }>(cook, 'POST', '/kitchen/events', {
          body: { ticketId: t.id, expectedVersion: before, action: 'BUMP' },
          key,
          expect: [200],
        });
        ctx.ledger.duplicates.push({
          kind: 'kitchen bump sent twice with one key',
          same: again.status === 200 && again.body.version === version,
          detail: `version ${String(version)} and ${String(again.body.version)}`,
        });
      }
      if (specialFor(t.orderId).includes('KITCHEN_RECALL') && !recalled.has(t.orderId)) {
        recalled.add(t.orderId);
        if (await act('RECALL')) {
          ctx.ledger.kitchen.recalls += 1;
          if (await act('BUMP')) ctx.ledger.kitchen.bumps += 1;
        }
      }
      if (t.kind !== 'CANCELLED') waitingReady.add(t.orderId);
    }
    // Ready on the order once no ticket of it is still open on the screen.
    const open = new Set(
      (queue.body.tickets ?? [])
        .filter((t) => t.status === 'QUEUED' || t.status === 'IN_PROGRESS')
        .map((t) => t.orderId),
    );
    for (const orderId of [...waitingReady]) {
      const order = await getOrder(ctx, orderId, cook);
      if (order.fulfillmentStatus !== 'IN_PRODUCTION') {
        waitingReady.delete(orderId);
        continue;
      }
      if (open.has(orderId)) continue;
      const res = await ctx.api.call<Snapshot>(cook, 'POST', `/orders/${orderId}/fulfillment`, {
        body: { expectedRevision: order.revision, action: 'READY' },
        expect: [200, 409],
      });
      if (res.status === 200) {
        ctx.ledger.kitchen.readies += 1;
        waitingReady.delete(orderId);
      }
    }
    await shopMinutes(ctx, 0.5);
  }
}

// ---- The drivers ------------------------------------------------------------------------------

/** One driver with the driver phone: takes the run the planner gives, delivers, collects, returns. */
export async function driver(ctx: RushContext, index: number, seed: number): Promise<void> {
  const d = ctx.sessions.drivers[index];
  if (!d) return;
  const r = rng(seed);
  const office = ctx.sessions.office;
  const api = ctx.api;
  const mine = async () =>
    (
      await api.call<{ active: RunDetail | null; next: PlannedRun | null }>(
        d.session,
        'GET',
        '/dispatch/mine',
      )
    ).body;
  for (;;) {
    let assignment = await mine();
    if (!assignment.active && assignment.next && assignment.next.stops.length > 0) {
      ctx.ledger.delivery.planned += 1;
      const started = await api.call(d.session, 'POST', '/dispatch/plan-commands', {
        body: {
          type: 'START',
          shiftId: d.shiftId,
          expectedVersion: assignment.next.version,
          runId: randomUUID(),
          foodInHand: true,
        },
        expect: [200, 409],
      });
      if (started.status === 200) ctx.ledger.delivery.started += 1;
      assignment = await mine();
    }
    const active = assignment.active;
    if (!active) {
      if (ctx.ordersDone) return;
      await shopMinutes(ctx, 0.5);
      continue;
    }
    const runId = active.run.id;
    const stops = [...active.run.stops].sort((a, b) => a.position - b.position);
    for (const stop of stops) {
      if (stop.deliveredAt !== null || stop.failure) continue;
      await shopMinutes(ctx, 3 + r() * 4);
      const fresh = (await mine()).active;
      const run = fresh?.run;
      const card = fresh?.orders.find((x) => x.id === stop.orderId);
      if (!run || !card) continue;
      const failed =
        ctx.ledger.orders.get(stop.orderId)?.script.specials.includes('FAILED_DELIVERY') === true;
      const fields = {
        runId,
        expectedVersion: run.version,
        orderId: stop.orderId,
        expectedRevision: card.revision,
      };
      if (failed) {
        // Nobody home: the driver reports it, the manager calls the order off (food back).
        const reported = await api.call(d.session, 'POST', '/dispatch/commands', {
          body: { type: 'REPORT_FAILURE', ...fields, reason: 'Nobody answered the door' },
        });
        if (reported.status !== 200) continue;
        ctx.ledger.delivery.failed += 1;
        const detail = (await api.call<RunDetail>(office, 'GET', `/dispatch/runs/${runId}`)).body;
        const o2 = detail.orders.find((x) => x.id === stop.orderId);
        await api.call(office, 'POST', '/dispatch/commands', {
          body: {
            type: 'RESOLVE_CANCEL',
            runId,
            expectedVersion: detail.run.version,
            orderId: stop.orderId,
            expectedRevision: o2?.revision ?? card.revision,
            reason: 'Customer unreachable; food returned',
          },
        });
        continue;
      }
      const delivered = await api.call(d.session, 'POST', '/dispatch/commands', {
        body: { type: 'DELIVER', ...fields },
      });
      if (delivered.status !== 200) continue;
      ctx.ledger.delivery.delivered += 1;
      let order = await getOrder(ctx, stop.orderId);
      if (
        order.paymentStatus === 'UNPAID' &&
        order.quote.ok &&
        order.quote.totalCents !== undefined
      ) {
        const amountCents = order.quote.totalCents;
        const tenderedCents = handedOver(amountCents, r() < 0.3);
        const cash = (
          await api.call<{ cash: { version: number } }>(
            d.session,
            'GET',
            `/cash/shifts/${d.shiftId}`,
          )
        ).body.cash;
        const captured = await api.call(d.session, 'POST', '/cash/commands', {
          body: {
            type: 'CAPTURE_CASH',
            shiftId: d.shiftId,
            expectedVersion: cash.version,
            orderId: order.id,
            expectedRevision: order.revision,
            amountCents,
            tenderedCents,
          },
          expect: [200, 201],
        });
        if (captured.status === 200 || captured.status === 201) {
          ctx.ledger.driverCash.push({
            orderId: order.id,
            shiftId: d.shiftId,
            amountCents,
            tenderedCents,
          });
          ctx.ledger.delivery.cashCaptures += 1;
        }
        order = await getOrder(ctx, stop.orderId);
      }
      await step(ctx, office, order, 'COMPLETED');
    }
    await shopMinutes(ctx, 2 + r() * 3);
    const back = (await mine()).active;
    if (back?.run.id === runId) {
      const returned = await api.call(d.session, 'POST', '/dispatch/commands', {
        body: { type: 'RETURN', runId, expectedVersion: back.run.version },
      });
      if (returned.status === 200) ctx.ledger.delivery.returned += 1;
    }
  }
}

// ---- The office and the faults --------------------------------------------------------------

interface PrintJobRow {
  id: string;
  status: string;
  checked: unknown;
}
async function printJobs(ctx: RushContext): Promise<PrintJobRow[]> {
  return (
    (await ctx.api.call<{ jobs?: PrintJobRow[] }>(ctx.sessions.office, 'GET', '/printing')).body
      .jobs ?? []
  );
}

/** The manager retries every failed ticket once the printer works again. */
export async function retryFailedPrints(ctx: RushContext): Promise<void> {
  for (const job of await printJobs(ctx)) {
    if (job.status !== 'FAILED') continue;
    const res = await ctx.api.call(ctx.sessions.office, 'POST', `/printing/jobs/${job.id}/retry`, {
      body: { reason: 'Printer back on' },
    });
    if (res.status === 200) ctx.ledger.print.retried += 1;
  }
}

/** The manager checks the paper for an uncertain ticket: it did print. */
export async function checkUnknownPrints(ctx: RushContext): Promise<void> {
  for (const job of await printJobs(ctx)) {
    if (job.status !== 'UNKNOWN' || job.checked !== null) continue;
    const res = await ctx.api.call(ctx.sessions.office, 'POST', `/printing/jobs/${job.id}/check`, {
      body: { outcome: 'PRINTED', reason: 'Ticket is on the rail' },
    });
    if (res.status === 200) ctx.ledger.print.checked += 1;
  }
}

async function noSale(ctx: RushContext, who: 'CASHIER' | 'MANAGER'): Promise<void> {
  const s = who === 'CASHIER' ? ctx.sessions.T1 : ctx.sessions.office;
  const body = { note: 'Change for the tip jar' };
  if (who === 'MANAGER') {
    const res = await ctx.api.call(s, 'POST', '/register/no-sale', { body, expect: [201] });
    if (res.status === 201) ctx.ledger.noSales += 1;
    return;
  }
  const refused = await ctx.api.call(s, 'POST', '/register/no-sale', { body, expect: [403] });
  const overrideId = await managerApproval(ctx, s, 'NO_SALE', refused, 'No sale');
  if (overrideId === undefined) return;
  const res = await ctx.api.call(s, 'POST', '/register/no-sale', {
    body: { ...body, overrideId },
    expect: [201],
  });
  if (res.status === 201) ctx.ledger.noSales += 1;
}

async function setSoldOut(ctx: RushContext, soldOut: boolean): Promise<void> {
  const res = await ctx.api.call<{ available: boolean; changed: boolean }>(
    ctx.sessions.office,
    'POST',
    `/menu/items/${SOLD_OUT_ITEM}/availability`,
    { body: { available: !soldOut } },
  );
  if (res.status !== 200 || res.body.available === soldOut || !res.body.changed)
    problem(ctx, `86 ${soldOut ? 'on' : 'off'} answered ${String(res.status)}`);
  ctx.soldOut = soldOut;
}

/** The plan's faults and the manager's chores, at their shop times. */
export async function faults(ctx: RushContext): Promise<void> {
  const f = ctx.plan.faults;
  const events: { at: number; run: () => Promise<void>; label: string }[] = [
    {
      at: f.printerDown[0],
      label: 'printer off',
      run: () => {
        ctx.printer.up = false;
        ctx.ledger.print.offAt = ctx.clock.now();
        return Promise.resolve();
      },
    },
    {
      at: f.printerDown[1],
      label: 'printer back',
      run: async () => {
        ctx.printer.up = true;
        const from = ctx.ledger.print.offAt;
        if (from !== undefined) ctx.ledger.print.outages.push({ from, to: ctx.clock.now() });
        await shopMinutes(ctx, 0.5);
        await retryFailedPrints(ctx);
      },
    },
    {
      at: f.printerDropAt,
      label: 'printer drops a connection after writing',
      run: async () => {
        ctx.printer.dropAfterWrite = 1;
        while (ctx.printer.dropAfterWrite > 0 && !ctx.ordersDone) await shopMinutes(ctx, 0.25);
        await shopMinutes(ctx, 1);
        await checkUnknownPrints(ctx);
      },
    },
    { at: f.soldOutAt, label: `${SOLD_OUT_ITEM} sold out (86)`, run: () => setSoldOut(ctx, true) },
    { at: f.backInStockAt, label: `${SOLD_OUT_ITEM} back`, run: () => setSoldOut(ctx, false) },
    {
      at: f.internetCut[0],
      label: 'internet cut',
      run: async () => {
        ctx.online.up = false;
        await ctx.hub.setInternet(false);
      },
    },
    {
      at: f.internetCut[1],
      label: 'internet back',
      run: async () => {
        ctx.online.up = true;
        await ctx.hub.setInternet(true);
      },
    },
    {
      at: f.hubCrashAt,
      label: 'hub crash and restart',
      run: async () => {
        ctx.ledger.crashAtReal = Date.now();
        ctx.hub.crash();
        await sleepReal(1500);
        await ctx.hub.start();
        ctx.ledger.restartedAtReal = Date.now();
        await ctx.onRestart();
      },
    },
    ...f.noSales.map((n) => ({
      at: n.at,
      label: `no sale (${n.who})`,
      run: () => noSale(ctx, n.who),
    })),
  ];
  events.sort((a, b) => a.at - b.at);
  await Promise.all(
    events.map(async (e) => {
      await untilMinute(ctx, e.at);
      ctx.log(`minute ${e.at.toFixed(1)}: ${e.label}`);
      await e.run();
    }),
  );
}

/** Each terminal's open-orders list, refreshed every shop minute (the counter board). */
export async function counterBoards(ctx: RushContext): Promise<void> {
  const boards = [ctx.sessions.T1, ctx.sessions.T2, ctx.sessions.T3];
  while (!ctx.ordersDone) {
    for (const s of boards)
      await ctx.api.call(s, 'GET', '/orders?status=ACCEPTED,IN_PRODUCTION,READY&limit=200', {
        metric: 'openOrders',
      });
    await shopMinutes(ctx, 1);
  }
}

// ---- Setup ------------------------------------------------------------------------------------

export async function makeCustomers(api: Api, s: Session, count: number): Promise<CustomerRef[]> {
  const out: CustomerRef[] = [];
  for (let i = 0; i < count; i++) {
    const phoneId = randomUUID();
    const inside = i < 60;
    const outside = i === OUTSIDE_CUSTOMER;
    const addressId = inside || outside ? randomUUID() : undefined;
    const address = addressFor(i, outside);
    const res = await api.call<{ customerId: string; version: number }>(s, 'POST', '/customers', {
      body: {
        id: randomUUID(),
        details: {
          name: `Load guest ${String(i)}`,
          notes: '',
          flags: [],
          phones: [{ id: phoneId, label: 'Mobile', number: phoneFor(i), primary: true }],
          addresses:
            addressId === undefined
              ? []
              : [
                  {
                    id: addressId,
                    label: 'Home',
                    ...address,
                    line2: '',
                    instructions: '',
                    primary: true,
                  },
                ],
        },
      },
      expect: [201],
    });
    if (res.status !== 201) throw new Error(`customer ${String(i)} was not created`);
    out.push({ customerId: res.body.customerId, version: res.body.version, phoneId, addressId });
  }
  return out;
}
