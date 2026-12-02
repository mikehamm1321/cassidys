import { sql } from 'kysely';
import type {
  Adjustment,
  CartLine,
  DeliveryResolution,
  Fee,
  FulfillmentType,
  ModifierAction,
  OrderSnapshot,
  Portion,
  PricedLine,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { cassidysMenuInput, fakeClock } from '@cassidys/testing';
import type { Db } from '../../src/db';
import { MenuStore } from '../../src/menu/store';
import { OrderStore } from '../../src/orders/store';

/**
 * Wave 16 (w53) report fixtures: a synthetic shop on Cassidy's menu, and orders written
 * through the order store with hand-priced lines (one base price each), so every report
 * figure can be worked out by hand. The kitchen and delivery steps the order store does not
 * write (sent, fired, the delivery trip) go straight into their tables, as the service
 * report's tests do, so each time is exact.
 */
export interface ReportShop {
  locationId: string;
  menuVersionId: string;
  actor: { deviceId: string; employeeId: string };
}

export const ITEMS = {
  combination: { id: 'pizza_combination', name: 'Combination' },
  cheese: { id: 'pizza_cheese', name: 'Cheese Pizza' },
  sticks: { id: 'breadsticks', name: 'Bread Sticks' },
} as const;
export const SIZES = {
  large: { id: 'large', name: 'Large' },
  regular: { id: 'regular', name: 'Regular' },
} as const;

export async function reportShop(
  db: Db,
  settings: Record<string, unknown> = {},
): Promise<ReportShop> {
  const clock = fakeClock('2026-11-01T20:00:00Z');
  const locationId = systemIdGen.next();
  const actor = { deviceId: systemIdGen.next(), employeeId: systemIdGen.next() };
  await db
    .insertInto('locations')
    .values({
      id: locationId,
      slug: locationId,
      name: 'Synthetic reports',
      timezone: 'America/Los_Angeles',
      business_day_cutoff: '04:00',
      currency: 'USD',
      settings: JSON.stringify(settings),
    })
    .execute();
  await db
    .insertInto('devices')
    .values({
      id: actor.deviceId,
      location_id: locationId,
      kind: 'TERMINAL',
      name: 'Synthetic',
      token_hash: actor.deviceId,
    })
    .execute();
  await addEmployee(db, locationId, actor.employeeId, 'Synthetic manager', 'MANAGER');
  const menus = new MenuStore(db, clock, systemIdGen);
  await menus.saveDraft(locationId, cassidysMenuInput(locationId), { updatedBy: null });
  return { locationId, menuVersionId: (await menus.publish(locationId)).id, actor };
}

export async function addEmployee(
  db: Db,
  locationId: string,
  id: string,
  name: string,
  role = 'DRIVER',
): Promise<void> {
  await db
    .insertInto('employees')
    .values({
      id,
      location_id: locationId,
      display_name: name,
      role_id: role,
      pin_hash: 'fixture',
      active: true,
      failed_pin_attempts: 0,
      locked_until: null,
      created_at: new Date('2026-11-01T20:00:00Z'),
      updated_at: new Date('2026-11-01T20:00:00Z'),
    })
    .execute();
}

export interface OrderSpec {
  /** Business date; the order is recorded at noon that day. */
  date: string;
  channel?: OrderSnapshot['channel'];
  type?: FulfillmentType;
  status?: OrderSnapshot['fulfillmentStatus'];
  lines: {
    item: { id: string; name: string };
    size?: { id: string; name: string };
    /** The base price of one; the line's total is (cents + its modifiers' cents) × quantity. */
    cents: number;
    /** RPT-S1: more than one (default 1). */
    quantity?: number;
    /**
     * RPT-S2: choices on the line, each priced per unit: a component and, unless it is a
     * group's default (`included`, an INCLUDED component, as the engine adds them), a cart
     * modifier, so the topping tally sees what was asked for.
     */
    modifiers?: {
      id: string;
      name: string;
      cents?: number;
      portion?: Portion;
      action?: ModifierAction;
      included?: boolean;
    }[];
  }[];
  /** Discounts given (positive cents), all on the first line. */
  discounts?: { kind: Adjustment['kind']; label: string; cents: number }[];
  fees?: Fee[];
  displayNumber?: number;
  /** When it was sent (OrderSubmitted) and fired (OrderFired), an ISO instant. */
  sentAt?: string;
  promisedAt?: string;
  /** The hub's delivery evidence: a zone and a stored position. */
  zone?: { id: string; name: string };
  position?: { latitude: number; longitude: number };
}

/** Writes one order through the order store; returns its id. */
export async function writeOrder(db: Db, shop: ReportShop, spec: OrderSpec): Promise<string> {
  const clock = fakeClock(`${spec.date}T20:00:00Z`);
  const id = systemIdGen.next();
  const discounts = spec.discounts ?? [];
  const discountCents = discounts.reduce((s, d) => s + d.cents, 0);
  const lines: PricedLine[] = spec.lines.map((l, i) => {
    const size = l.size ?? SIZES.large;
    const off = i === 0 ? discountCents : 0;
    const quantity = l.quantity ?? 1;
    const mods = l.modifiers ?? [];
    const unit = l.cents + mods.reduce((s, m) => s + (m.cents ?? 0), 0);
    return {
      lineId: `l${String(i)}`,
      itemId: l.item.id,
      itemName: l.item.name,
      variantId: size.id,
      variantName: size.name,
      sizeKey: size.id,
      quantity,
      taxCategoryId: 'prepared_food',
      components: [
        { kind: 'BASE', label: l.item.name, cents: l.cents },
        ...mods.map((m) => ({
          kind: m.included === true ? ('INCLUDED' as const) : ('MODIFIER' as const),
          label: m.name,
          cents: m.cents ?? 0,
          modifierId: m.id,
          portion: m.portion ?? 'WHOLE',
          action: m.action ?? 'ADD',
        })),
      ],
      unitCents: unit,
      extendedCents: unit * quantity,
      discountCents: off,
      taxableCents: unit * quantity - off,
      toppingCount: 0,
      kitchen: { name: l.item.name, modifiers: [] },
    };
  });
  const cart: CartLine[] = spec.lines.map((l, i) => ({
    lineId: `l${String(i)}`,
    itemId: l.item.id,
    variantId: (l.size ?? SIZES.large).id,
    quantity: l.quantity ?? 1,
    modifiers: (l.modifiers ?? [])
      .filter((m) => m.included !== true)
      .map((m) => ({
        modifierId: m.id,
        action: m.action ?? 'ADD',
        portion: m.portion ?? 'WHOLE',
        quantity: 1,
      })),
  }));
  const fees = spec.fees ?? [];
  const feeCents = fees.reduce((s, f) => s + f.cents, 0);
  const subtotalCents = lines.reduce((s, l) => s + l.extendedCents, 0);
  const delivery: DeliveryResolution | null =
    spec.zone === undefined && spec.position === undefined
      ? null
      : {
          menuVersionId: shop.menuVersionId,
          checkedAt: clock.nowIso(),
          eligibility:
            spec.zone === undefined
              ? { status: 'BLOCKED', reason: 'ADDRESS_UNRESOLVED' }
              : {
                  status: 'MATCH',
                  zoneId: spec.zone.id,
                  zoneName: spec.zone.name,
                  feeCents: feeCents,
                  minimumSubtotalCents: 0,
                },
          location:
            spec.position === undefined
              ? null
              : {
                  status: 'MATCH',
                  coordinates: spec.position,
                  precision: 'ROOFTOP',
                  provider: 'synthetic',
                  lookedUpAt: clock.nowIso(),
                  freshUntil: clock.nowIso(),
                  source: 'CACHE',
                  stale: false,
                },
          notices: [],
        };
  const snapshot: OrderSnapshot = {
    id,
    locationId: shop.locationId,
    revision: 1,
    channel: spec.channel ?? 'COUNTER',
    fulfillment: { type: spec.type ?? 'PICKUP' },
    fulfillmentStatus: spec.status ?? 'COMPLETED',
    paymentStatus: 'UNPAID',
    displayNumber: spec.displayNumber ?? null,
    businessDate: spec.date,
    cart: { lines: cart, couponCodes: [], declinedComplimentary: [] },
    menuVersionId: shop.menuVersionId,
    pricedAt: clock.nowIso(),
    submittedAt: spec.sentAt ?? clock.nowIso(),
    createdBy: shop.actor,
    createdAt: clock.nowIso(),
    updatedAt: clock.nowIso(),
    ...(delivery === null ? {} : { delivery }),
    ...(spec.promisedAt === undefined
      ? {}
      : {
          promise: {
            promisedAt: spec.promisedAt,
            calculatedAt: spec.sentAt ?? clock.nowIso(),
            timeZone: 'America/Los_Angeles',
            basis: 'BASE_PLUS_LOAD' as const,
            baseMinutes: 30,
            loadMinutes: 0,
            openOrders: 0,
          },
        }),
    quote: {
      ok: true,
      menuVersionId: shop.menuVersionId,
      lines,
      adjustments: discounts.map((d) => ({
        id: systemIdGen.next(),
        kind: d.kind,
        label: d.label,
        cents: -d.cents,
        lineIds: ['l0'],
        requiresManager: false,
      })),
      fees,
      taxes: [],
      subtotalCents,
      discountCents,
      feeCents,
      taxCents: 0,
      totalCents: subtotalCents - discountCents + feeCents,
      explanation: [],
      complimentary: [],
      suggestions: [],
      warnings: [],
    },
  };
  await new OrderStore(db, clock, systemIdGen).create({
    snapshot,
    actor: shop.actor,
    occurredAt: clock.now(),
    events: [
      {
        type: 'OrderDrafted',
        channel: snapshot.channel,
        fulfillment: snapshot.fulfillment,
        cart: snapshot.cart,
      },
    ],
  });
  if (spec.sentAt !== undefined) {
    const at = new Date(spec.sentAt);
    await addEvents(db, shop, id, [
      ['OrderSubmitted', at],
      ['OrderFired', at],
    ]);
  }
  return id;
}

/** Appends lifecycle events to an order, after the ones it has. */
export async function addEvents(
  db: Db,
  shop: ReportShop,
  orderId: string,
  events: [string, Date][],
): Promise<void> {
  const { rows } = await sql<{ seq: number | null }>`
    SELECT max(seq)::int AS seq FROM order_events WHERE order_id = ${orderId}`.execute(db);
  const after = rows[0]?.seq ?? 0;
  await db
    .insertInto('order_events')
    .values(
      events.map(([type, when], i) => ({
        id: systemIdGen.next(),
        order_id: orderId,
        location_id: shop.locationId,
        revision: 1,
        seq: after + i + 1,
        type,
        payload: JSON.stringify({ type }),
        device_id: shop.actor.deviceId,
        employee_id: null,
        occurred_at: when,
        recorded_at: when,
      })),
    )
    .execute();
}

/** A driver's closed shift for the day. */
export async function driverShift(
  db: Db,
  shop: ReportShop,
  employeeId: string,
  opened: Date,
  closed: Date,
): Promise<string> {
  const shift = systemIdGen.next();
  await sql`INSERT INTO driver_shifts(id,location_id,employee_id,bank_cents,status,availability,version,opened_at,closed_at)
    VALUES(${shift},${shop.locationId},${employeeId},0,'CLOSED','UNAVAILABLE',2,${opened},${closed})`.execute(
    db,
  );
  return shift;
}

/** One trip: the stops in order, each delivered at its time (or failed: null). */
export async function trip(
  db: Db,
  shop: ReportShop,
  driver: { id: string; shift: string },
  departed: Date,
  stops: { orderId: string; delivered: Date | null }[],
): Promise<string> {
  const runId = systemIdGen.next();
  const last = Math.max(departed.getTime(), ...stops.map((s) => s.delivered?.getTime() ?? 0));
  const back = new Date(last + 5 * 60_000);
  await sql`INSERT INTO delivery_runs(id,location_id,shift_id,employee_id,version,status,departed_at,returned_at)
    VALUES(${runId},${shop.locationId},${driver.shift},${driver.id},2,'RETURNED',${departed},${back})`.execute(
    db,
  );
  for (const [i, s] of stops.entries()) {
    const failed = s.delivered === null ? new Date(departed.getTime() + 10 * 60_000) : null;
    await sql`INSERT INTO delivery_run_stops(location_id,run_id,order_id,position,delivered_at,active,failed_at,failure_reason)
      VALUES(${shop.locationId},${runId},${s.orderId},${i + 1},${s.delivered},false,${failed},${failed ? 'No answer' : null})`.execute(
      db,
    );
  }
  return runId;
}
