import type { OrderSnapshot } from '@cassidys/contracts';
import { businessDate, systemIdGen } from '@cassidys/domain';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';
import type { Db } from '../../src/db';
import { MenuStore } from '../../src/menu/store';
import { OrderStore } from '../../src/orders/store';
import { TenderStore } from '../../src/accounting/tender';
import { BusinessDayStore } from '../../src/reports/business-day';

export async function businessDayFixture(db: Db, at = '2026-11-10T20:00:00Z') {
  const locationId = systemIdGen.next(),
    clock = fakeClock(at);
  const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
  await db
    .insertInto('locations')
    .values({
      id: locationId,
      slug: locationId,
      name: 'Synthetic close',
      timezone: 'America/Los_Angeles',
      business_day_cutoff: '04:00',
      currency: 'USD',
      settings: '{}',
    })
    .execute();
  await db
    .insertInto('devices')
    .values({
      id: actor.deviceId,
      location_id: locationId,
      kind: 'TERMINAL',
      name: 'Synthetic close',
      token_hash: actor.deviceId,
    })
    .execute();
  await db
    .insertInto('employees')
    .values({
      id: actor.employeeId,
      location_id: locationId,
      display_name: 'Synthetic manager',
      role_id: 'MANAGER',
      pin_hash: 'fixture',
      active: true,
      failed_pin_attempts: 0,
      locked_until: null,
      created_at: clock.now(),
      updated_at: clock.now(),
    })
    .execute();
  const menus = new MenuStore(db, clock, systemIdGen);
  await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
  const menuId = (await menus.publish(locationId)).id;
  const orders = new OrderStore(db, clock, systemIdGen),
    tenders = new TenderStore(db, clock, systemIdGen);
  const store = new BusinessDayStore(db, clock, systemIdGen);
  const context = { actor, key: systemIdGen.next(), canClose: true };
  async function order(
    totalCents = 1000,
    status: OrderSnapshot['fulfillmentStatus'] = 'READY',
    scheduledAt?: string,
  ) {
    const snapshot: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP', ...(scheduledAt === undefined ? {} : { scheduledAt }) },
      fulfillmentStatus: status,
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: businessDate(clock.now(), 'America/Los_Angeles', '04:00'),
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: clock.nowIso(),
      submittedAt: clock.nowIso(),
      createdBy: actor,
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: totalCents,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    return orders.create({
      snapshot,
      actor,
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
  }
  const record = (
    snapshot: OrderSnapshot,
    tender: 'CASH' | 'CREDIT' = 'CASH',
    key = systemIdGen.next(),
  ) => {
    if (!snapshot.quote.ok) throw new Error('Unpriced fixture');
    return tenders.record(
      locationId,
      {
        orderId: snapshot.id,
        expectedRevision: snapshot.revision,
        tender,
        amountCents: snapshot.quote.totalCents,
        ...(tender === 'CASH' ? { tenderedCents: snapshot.quote.totalCents } : {}),
      },
      { actor, key, canRecord: true },
    );
  };
  async function complete(id: string) {
    const current = await orders.get(id);
    if (!current) throw new Error('Missing fixture');
    return orders.revise(id, current.revision, {
      snapshot: { ...current, fulfillmentStatus: 'COMPLETED', revision: current.revision + 1 },
      actor,
      occurredAt: clock.now(),
      events: [{ type: 'OrderCompleted' }],
    });
  }
  const review = (date?: string) => store.review(locationId, date);
  const close = async (date?: string) => {
    const view = await review(date);
    return store.close(
      locationId,
      { businessDate: view.report.businessDate, reviewToken: view.reviewToken },
      context,
    );
  };
  return {
    locationId,
    clock,
    actor,
    context,
    store,
    orders,
    tenders,
    order,
    record,
    complete,
    review,
    close,
  };
}
