import { beforeEach, describe, expect, it } from 'vitest';
import type {
  CreateOrderRequest,
  CustomerMessageContent,
  OnlineOrderForHub,
  OnlineOrderResult,
  OrderSnapshot,
  PublishedMenu,
} from '@cassidys/contracts';
import { fakeClock } from '@cassidys/testing';
import { ApiError } from '../src/errors';
import {
  ONLINE_ACTOR,
  OnlineIntake,
  webOrderNote,
  type IntakeOrders,
  type OrderingClient,
} from '../src/online/intake';

/**
 * M8-T02 (ADR-0015): the hub's side of online ordering, against a scripted ordering
 * service and a scripted order book. The hub claims before it creates, creates once, tells
 * the customer "accepted" only when a person at the shop sent the order, and never leaves
 * a claimed order without an answer.
 */
const ID = '019a4b2c-0000-7000-8000-0000000000a1';
const OTHER = '019a4b2c-0000-7000-8000-0000000000a2';
const MENU = { id: '019a4b2c-0000-7000-8000-00000000aa01', version: 4 } as PublishedMenu;
const T0 = '2026-11-10T22:00:30.000Z';

function webOrder(over: Partial<OnlineOrderForHub> = {}): OnlineOrderForHub {
  return {
    id: ID,
    receivedAt: '2026-11-10T22:00:00.000Z',
    status: 'RECEIVED',
    menuVersionId: MENU.id,
    quotedTotalCents: 957,
    request: {
      cart: {
        lines: [
          { itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] },
          { lineId: 'mine', itemId: 'soda', variantId: 'can', quantity: 2, modifiers: [] },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      fulfillment: { type: 'PICKUP', note: 'ring the bell' },
      customer: { name: 'Pat Example', phone: '+15035550100' },
      payment: 'AT_PICKUP',
      expectedTotalCents: 957,
    },
    ...over,
  };
}

describe('the hub takes online orders (M8-T02)', () => {
  const clock = fakeClock(T0);
  let waiting: unknown[];
  let calls: string[];
  let results: Record<string, OnlineOrderResult>;
  let book: Map<string, OrderSnapshot>;
  let created: CreateOrderRequest[];
  let contacts: Record<string, { name: string; phone: string }>;
  let serviceDown: boolean;
  let serviceMenu: string | null;
  let menuFails: boolean;
  let createFails: Error | undefined;
  let deliveryOn: boolean;
  let pickupTotal: number | null;
  let pickupFails: Error | undefined;
  let hubTotal: number;
  let hubPriced: boolean;
  let accepting: boolean;
  let menu: PublishedMenu | undefined;
  let errors: unknown[];
  let resultFails: boolean;
  /** How the scripted order book answers a cancel: the hub's real refusals, by code. */
  let cancelRefuses: string | undefined;
  /** Drafts the intake itself cancelled (its hand-back), as against a person at the shop. */
  let cancelledByIntake: Set<string>;
  /** Order texts (M8-T07b): whether the hub has them, what it queued, and a queue that fails. */
  let textsOn: boolean | Error;
  let texted: { orderId: string; optIn: boolean; phone: string; content: CustomerMessageContent }[];
  let textFails: Error | undefined;
  let resultGone: boolean;
  let beats: { accepting: boolean; delivery: boolean; texts: boolean }[];

  const orderRow = (id: string) =>
    waiting.find((w): w is OnlineOrderForHub => (w as { id?: string }).id === id);
  const client: OrderingClient = {
    heartbeat: (body) => {
      if (serviceDown) return Promise.reject(new Error('ECONNREFUSED'));
      calls.push(`heartbeat:${String(body.accepting)}:${String(body.delivery)}`);
      beats.push(body);
      return Promise.resolve({ menuVersionId: serviceMenu });
    },
    pushMenu: (pushed) => {
      if (menuFails) return Promise.reject(new Error('ordering service answered 413'));
      calls.push(`menu:${pushed.versionId}:${pushed.storeName}:${pushed.timeZone}`);
      serviceMenu = pushed.versionId;
      return Promise.resolve();
    },
    orders: () => Promise.resolve(waiting),
    claim: (id) => {
      calls.push(`claim:${id}`);
      const order = orderRow(id);
      if (order === undefined) return Promise.resolve('GONE');
      order.status = 'CLAIMED';
      return Promise.resolve('CLAIMED');
    },
    result: (id, result) => {
      if (resultFails) return Promise.reject(new Error('ECONNRESET'));
      calls.push(`result:${result.outcome}`);
      if (resultGone) return Promise.resolve('GONE');
      results[id] = result;
      waiting = waiting.filter((w) => (w as { id?: string }).id !== id);
      return Promise.resolve('OK');
    },
  };
  const orders: IntakeOrders = {
    get: (id) => Promise.resolve(book.get(id)),
    create: (request, actor) => {
      if (createFails !== undefined) return Promise.reject(createFails);
      if (book.has(request.id ?? '')) return Promise.reject(ApiError.conflict('ORDER_EXISTS', 'x'));
      created.push(request);
      const snapshot = {
        id: request.id,
        revision: 1,
        channel: request.channel,
        fulfillment: request.fulfillment,
        paymentStatus: 'UNPAID',
        fulfillmentStatus: 'DRAFT',
        displayNumber: null,
        createdBy: actor,
        createdAt: clock.nowIso(),
        quote: hubPriced ? { ok: true, totalCents: hubTotal } : { ok: false, errors: [] },
      } as unknown as OrderSnapshot;
      book.set(snapshot.id, snapshot);
      return Promise.resolve(snapshot);
    },
    pickupPrice: () =>
      pickupFails !== undefined
        ? Promise.reject(pickupFails)
        : Promise.resolve(
            (pickupTotal === null
              ? { ok: false, errors: [] }
              : { ok: true, totalCents: pickupTotal }) as never,
          ),
    rememberContact: (orderId, contact) => {
      contacts[orderId] = contact;
      return Promise.resolve();
    },
    cancelDraft: (id, expectedRevision, _actor, reason, evenIfTouched) => {
      const current = book.get(id);
      calls.push(`cancel:${String(expectedRevision)}:${String(evenIfTouched)}:${reason}`);
      if (cancelRefuses !== undefined) {
        const refusal =
          cancelRefuses === 'PBD01'
            ? Object.assign(new Error('closed'), { code: 'PBD01' })
            : ApiError.conflict(cancelRefuses, 'x');
        return Promise.reject(refusal);
      }
      if (current?.fulfillmentStatus !== 'DRAFT')
        return Promise.reject(ApiError.conflict('AI_ORDER_SENT', 'x'));
      if (current.revision !== expectedRevision)
        return Promise.reject(ApiError.conflict('ORDER_REVISION_CONFLICT', 'x'));
      if (current.revision > 1 && !evenIfTouched)
        return Promise.reject(ApiError.conflict('AI_ORDER_IN_REVIEW', 'x'));
      const next = { ...current, fulfillmentStatus: 'CANCELLED' } as OrderSnapshot;
      book.set(id, next);
      cancelledByIntake.add(id);
      return Promise.resolve(next);
    },
    // Cancelled on the book by `staff`, not by the intake's own hand-back.
    cancelledByPerson: (id) =>
      Promise.resolve(
        book.get(id)?.fulfillmentStatus === 'CANCELLED' && !cancelledByIntake.has(id),
      ),
  };
  const intake = () =>
    new OnlineIntake({
      client,
      orders,
      latestMenu: () => Promise.resolve(menu),
      clock,
      store: { name: "Cassidy's Pizza", phone: '555-0100', timeZone: 'America/Los_Angeles' },
      accepting: () => accepting,
      delivery: () => Promise.resolve(deliveryOn),
      onError: (error) => errors.push(error),
      texts: {
        available: () =>
          textsOn instanceof Error ? Promise.reject(textsOn) : Promise.resolve(textsOn),
        enqueue: (message) => {
          if (textFails !== undefined) return Promise.reject(textFails);
          texted.push(message);
          return Promise.resolve({ outcome: 'QUEUED' });
        },
      },
    });
  /** A person at the shop changes the draft: the order moves on by one revision. */
  const staff = (change: Partial<OrderSnapshot>, id = ID) => {
    const current = book.get(id);
    if (current) book.set(id, { ...current, ...change, revision: current.revision + 1 });
  };
  const reason = (id = ID) => (results[id] as { reason?: string } | undefined)?.reason ?? '';

  beforeEach(() => {
    clock.set(T0);
    waiting = [];
    calls = [];
    results = {};
    book = new Map();
    created = [];
    contacts = {};
    serviceDown = false;
    serviceMenu = null;
    menuFails = false;
    createFails = undefined;
    deliveryOn = false;
    pickupTotal = 900;
    pickupFails = undefined;
    hubTotal = 957;
    hubPriced = true;
    accepting = true;
    menu = MENU;
    errors = [];
    resultFails = false;
    cancelRefuses = undefined;
    cancelledByIntake = new Set();
    textsOn = false;
    texted = [];
    textFails = undefined;
    resultGone = false;
    beats = [];
  });

  it('says it is here and sends the menu whenever the service does not hold the current one', async () => {
    const hub = intake();
    expect(await hub.runOnce()).toMatchObject({ reached: true, menuPushed: true });
    expect(calls).toEqual([
      'heartbeat:true:false',
      `menu:${MENU.id}:Cassidy's Pizza:America/Los_Angeles`,
    ]);
    expect((await hub.runOnce()).menuPushed).toBe(false);
    // A newly published menu goes up; so does the same menu after the service lost it.
    menu = { ...MENU, id: '019a4b2c-0000-7000-8000-00000000aa02', version: 5 };
    expect((await hub.runOnce()).menuPushed).toBe(true);
    serviceMenu = null;
    expect((await hub.runOnce()).menuPushed).toBe(true);
    // A closed day or a manager's pause is said on every heartbeat.
    accepting = false;
    calls = [];
    await hub.runOnce();
    expect(calls).toEqual(['heartbeat:false:false']);
  });

  it('with the service away it does nothing, and tries again next pass', async () => {
    serviceDown = true;
    waiting = [webOrder()];
    const hub = intake();
    expect(await hub.runOnce()).toMatchObject({ reached: false, created: 0 });
    expect(created).toEqual([]);
    expect(errors).toHaveLength(1);
    serviceDown = false;
    expect(await hub.runOnce()).toMatchObject({ reached: true, menuPushed: true, created: 1 });
  });

  it('a menu that cannot be pushed does not keep placed orders from the shop', async () => {
    menuFails = true;
    waiting = [webOrder()];
    expect(await intake().runOnce()).toMatchObject({
      reached: true,
      menuPushed: false,
      created: 1,
    });
    expect(errors).toHaveLength(1);
  });

  it('claims, then creates a WEB draft that waits for a person; no answer yet', async () => {
    waiting = [webOrder()];
    const pass = await intake().runOnce();
    expect(pass).toMatchObject({ created: 1, accepted: 0, refused: 0 });
    expect(calls.indexOf(`claim:${ID}`)).toBeGreaterThan(-1);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      id: ID,
      channel: 'WEB',
      fulfillment: { type: 'PICKUP' },
      isFirstOrder: false,
    });
    // Every line has an id the hub can name; the customer's own is kept.
    const lineIds = created[0]?.cart.lines.map((l) => l.lineId);
    expect(lineIds?.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(lineIds).toContain('mine');
    expect(book.get(ID)?.createdBy).toEqual(ONLINE_ACTOR);
    expect(results).toEqual({});
    // Who ordered is kept beside the order, not in its note.
    expect(contacts[ID]).toEqual({
      name: 'Pat Example',
      phone: '+15035550100',
      quotedTotalCents: 957,
    });
    expect(created[0]?.fulfillment.note).not.toContain('5035550100');
  });

  describe('a delivery ordered on the website (M8-T06a)', () => {
    const address = {
      line1: '42 Oak Street',
      line2: '',
      city: 'Portland',
      region: 'OR',
      postalCode: '97214',
      instructions: '',
    };
    const delivery = (): OnlineOrderForHub => {
      const order = webOrder();
      order.request = {
        ...order.request,
        fulfillment: { type: 'DELIVERY' },
        address,
        payment: 'TO_DRIVER',
      };
      return order;
    };
    const withZones = (active: boolean) =>
      ({
        ...MENU,
        document: { delivery: { zones: [{ id: 'z', active }] } },
      }) as unknown as PublishedMenu;

    it('is offered only when the shop switched it on and the menu has an area to price it', async () => {
      menu = withZones(true);
      await intake().runOnce();
      deliveryOn = true;
      await intake().runOnce();
      menu = withZones(false);
      await intake().runOnce();
      expect(calls.filter((c) => c.startsWith('heartbeat'))).toEqual([
        'heartbeat:true:false',
        'heartbeat:true:true',
        'heartbeat:true:false',
      ]);
    });

    it('switched off since the customer ordered: handed back, nothing created', async () => {
      menu = withZones(true);
      waiting = [delivery()];
      await intake().runOnce();
      expect(created).toEqual([]);
      expect(reason()).toMatch(/not taking delivery orders online/);
    });

    it('a cart the shop cannot make, or one already dearer than agreed, never becomes a draft', async () => {
      menu = withZones(true);
      deliveryOn = true;
      pickupTotal = null;
      waiting = [delivery()];
      await intake().runOnce();
      expect(created).toEqual([]);
      expect(reason()).toMatch(/not available right now/);

      results = {};
      pickupTotal = 958;
      waiting = [delivery()];
      await intake().runOnce();
      expect(created).toEqual([]);
      expect(reason()).toMatch(/A price changed/);
    });

    it('waits as a DELIVERY draft with the address beside it, and is not handed back for having no price yet', async () => {
      menu = withZones(true);
      deliveryOn = true;
      hubPriced = false;
      waiting = [delivery()];
      await intake().runOnce();
      expect(created[0]?.fulfillment).toEqual({
        type: 'DELIVERY',
        note: 'WEB ORDER · DELIVERY · NOT PAID: pays the driver · quoted $9.57 · for Pat Example',
      });
      expect(contacts[ID]).toEqual({
        name: 'Pat Example',
        phone: '+15035550100',
        quotedTotalCents: 957,
        address,
      });
      expect(JSON.stringify(created[0])).not.toContain('Oak Street');
      const draft = book.get(ID);
      if (draft)
        book.set(ID, {
          ...draft,
          quote: { ok: false, errors: [{ code: 'DELIVERY_UNRESOLVED', message: 'x' }] },
        } as unknown as OrderSnapshot);
      await intake().runOnce();
      expect(results).toEqual({});
      expect(calls.filter((c) => c.startsWith('cancel'))).toEqual([]);
      // Nobody came: the usual deadline still hands it back.
      clock.advance(10 * 60_000 + 1_000);
      await intake().runOnce();
      expect(reason()).toMatch(/did not confirm this order in time/);
    });

    it('a pickup is not checked this way: its own draft is', async () => {
      pickupTotal = null;
      waiting = [webOrder()];
      await intake().runOnce();
      expect(created).toHaveLength(1);
    });
  });

  it('an order for later keeps its time; one whose time has passed is handed back saying so (M8-T06b)', async () => {
    const wanted = '2026-11-11T02:30:00.000Z';
    const later = webOrder();
    later.request = {
      ...later.request,
      fulfillment: { type: 'PICKUP', scheduledAt: wanted },
    };
    waiting = [later];
    await intake().runOnce();
    expect(created[0]?.fulfillment.scheduledAt).toBe(wanted);
    expect(results).toEqual({});

    book = new Map();
    created = [];
    createFails = ApiError.unprocessable('SCHEDULE_IN_PAST', 'x');
    waiting = [{ ...later, status: 'RECEIVED' }];
    await intake().runOnce();
    expect(reason()).toBe('The time you chose has passed. Please order again.');
  });

  it('an order the service let expire is never created here', async () => {
    waiting = [webOrder()];
    const realClaim = client.claim.bind(client);
    client.claim = () => Promise.resolve('GONE');
    await intake().runOnce();
    client.claim = realClaim;
    expect(created).toEqual([]);
    expect(results).toEqual({});
  });

  it('answers "accepted" with the number and the hub`s total once a person sent it', async () => {
    waiting = [webOrder()];
    const hub = intake();
    await hub.runOnce();
    // Still a draft: the next pass creates nothing new and answers nothing.
    expect(await hub.runOnce()).toMatchObject({ created: 0, accepted: 0 });
    expect(created).toHaveLength(1);
    staff({ fulfillmentStatus: 'ACCEPTED', displayNumber: 41 });
    expect(await hub.runOnce()).toMatchObject({ accepted: 1 });
    expect(results[ID]).toEqual({
      outcome: 'ACCEPTED',
      hubOrderId: ID,
      displayNumber: 41,
      totalCents: 957,
    });
  });

  it('tells the customer when the shop cancelled it', async () => {
    waiting = [webOrder()];
    const hub = intake();
    await hub.runOnce();
    staff({ fulfillmentStatus: 'CANCELLED' });
    await hub.runOnce();
    expect(results[ID]).toMatchObject({ outcome: 'REFUSED' });
    expect(reason()).toMatch(/cancelled this order.*call/i);
  });

  it('a hub that restarted between creating and answering picks the order up, never twice', async () => {
    waiting = [webOrder()];
    await intake().runOnce();
    // A new process: nothing in memory, the service still lists the order as claimed.
    const restarted = intake();
    expect(orderRow(ID)?.status).toBe('CLAIMED');
    calls = [];
    contacts = {};
    await restarted.runOnce();
    expect(created).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith('claim'))).toEqual([]);
    // The contact is written again in case the crash came before it.
    expect(contacts[ID]?.phone).toBe('+15035550100');
    staff({ fulfillmentStatus: 'IN_PRODUCTION', displayNumber: 7 });
    await restarted.runOnce();
    expect(results[ID]).toMatchObject({ outcome: 'ACCEPTED', displayNumber: 7 });
  });

  it('refuses what the hub cannot make, in words for the customer, and creates nothing', async () => {
    waiting = [webOrder()];
    createFails = new ApiError(422, 'ORDER_NOT_PRICEABLE', 'item breadsticks is 86ed (internal)');
    await intake().runOnce();
    expect(results[ID]).toMatchObject({ outcome: 'REFUSED' });
    expect(reason()).toMatch(/not available right now.*call the shop/i);
    // Nothing internal reaches the customer.
    expect(reason()).not.toMatch(/86|internal|breadsticks/);
  });

  it('a draft the hub could not price is taken back at once, not after ten minutes', async () => {
    hubPriced = false;
    waiting = [webOrder()];
    await intake().runOnce();
    expect(book.get(ID)?.fulfillmentStatus).toBe('CANCELLED');
    expect(reason()).toMatch(/not available right now/i);
  });

  it('a higher price at the shop than the customer agreed to is not sprung on them', async () => {
    hubTotal = 1057;
    waiting = [webOrder()];
    await intake().runOnce();
    expect(book.get(ID)?.fulfillmentStatus).toBe('CANCELLED');
    expect(reason()).toMatch(/price changed.*order again/i);
    // A lower or equal price is simply the price.
    hubTotal = 900;
    waiting = [webOrder({ id: OTHER })];
    await intake().runOnce();
    expect(book.get(OTHER)?.fulfillmentStatus).toBe('DRAFT');
    expect(results[OTHER]).toBeUndefined();
  });

  it('a delivery is refused until the hub can check its address', async () => {
    const order = webOrder();
    waiting = [
      {
        ...order,
        request: {
          ...order.request,
          fulfillment: { type: 'DELIVERY' },
          address: {
            line1: '1 Main St',
            line2: '',
            city: 'Portland',
            region: 'OR',
            postalCode: '97201',
            instructions: '',
          },
          payment: 'TO_DRIVER',
        },
      },
    ];
    await intake().runOnce();
    expect(created).toEqual([]);
    expect(results[ID]).toMatchObject({ outcome: 'REFUSED' });
  });

  it('keeps trying while the hub`s own database is busy, then gives the order back', async () => {
    waiting = [webOrder()];
    createFails = new Error('connection terminated');
    const hub = intake();
    await hub.runOnce();
    expect(results).toEqual({});
    expect(errors).toHaveLength(1);
    // Still failing twenty minutes after the hub first had it: the customer is told.
    clock.advance(20 * 60_000 + 1);
    await hub.runOnce();
    expect(results[ID]).toMatchObject({ outcome: 'REFUSED' });
    expect(reason()).toMatch(/could not take this order/i);
    expect(created).toEqual([]);
  });

  it('on a closed business day the customer is told at once', async () => {
    waiting = [webOrder()];
    createFails = Object.assign(new Error('This business day is closed'), { code: 'PBD01' });
    await intake().runOnce();
    expect(reason()).toMatch(/closed for the day/i);
  });

  it('a draft nobody touched in ten minutes is cancelled first, then the customer is told to call', async () => {
    waiting = [webOrder()];
    const hub = intake();
    await hub.runOnce();
    clock.advance(9 * 60_000);
    await hub.runOnce();
    expect(results).toEqual({});
    clock.advance(60_000 + 1);
    await hub.runOnce();
    expect(book.get(ID)?.fulfillmentStatus).toBe('CANCELLED');
    const cancel = calls.findIndex((c) => c.startsWith('cancel:1:false'));
    expect(cancel).toBeGreaterThan(-1);
    expect(cancel).toBeLessThan(calls.indexOf('result:REFUSED'));
    expect(reason()).toMatch(/did not confirm.*call/i);
  });

  it('the deadline runs on the hub`s clock, not on a time the service wrote', async () => {
    // The service's clock is an hour ahead: by its time the order is "from the future".
    waiting = [webOrder({ receivedAt: '2026-11-10T23:00:00.000Z' })];
    const hub = intake();
    await hub.runOnce();
    clock.advance(10 * 60_000 + 1);
    await hub.runOnce();
    expect(results[ID]).toMatchObject({ outcome: 'REFUSED' });
  });

  it('a draft staff changed but never sent still gets its answer, at twenty minutes', async () => {
    waiting = [webOrder()];
    const hub = intake();
    await hub.runOnce();
    // Someone fixed a line, then got pulled away.
    staff({});
    clock.advance(11 * 60_000);
    await hub.runOnce();
    // Not yet: a person is on it, so the first deadline does not take it from them.
    expect(results).toEqual({});
    expect(book.get(ID)?.fulfillmentStatus).toBe('DRAFT');
    clock.advance(9 * 60_000 + 1);
    await hub.runOnce();
    expect(book.get(ID)?.fulfillmentStatus).toBe('CANCELLED');
    expect(calls.some((c) => c.startsWith('cancel:2:true'))).toBe(true);
    expect(reason()).toMatch(/did not confirm/i);
  });

  it('never tells the customer "no" for a draft staff are sending right then', async () => {
    waiting = [webOrder()];
    const hub = intake();
    await hub.runOnce();
    clock.advance(21 * 60_000);
    // Staff sent it just as the time ran out: the intake read the draft a moment before.
    const seen = book.get(ID);
    orders.get = () => Promise.resolve(seen);
    staff({ fulfillmentStatus: 'ACCEPTED', displayNumber: 9 });
    await hub.runOnce();
    expect(results).toEqual({});
    orders.get = (id) => Promise.resolve(book.get(id));
    await hub.runOnce();
    expect(results[ID]).toMatchObject({ outcome: 'ACCEPTED', displayNumber: 9 });
  });

  it('a cancel that fails for a reason nobody planned for is reported, not swallowed', async () => {
    waiting = [webOrder()];
    const hub = intake();
    await hub.runOnce();
    clock.advance(10 * 60_000 + 1);
    cancelRefuses = 'SOMETHING_ELSE';
    errors = [];
    await hub.runOnce();
    expect(results).toEqual({});
    expect(errors).toHaveLength(1);
    // When the day closed under the draft nobody can send it any more: the customer is told.
    cancelRefuses = 'PBD01';
    await hub.runOnce();
    expect(reason()).toMatch(/did not confirm/i);
  });

  it('an answer the service did not get is given again on the next pass', async () => {
    waiting = [webOrder()];
    const hub = intake();
    await hub.runOnce();
    clock.advance(10 * 60_000 + 1);
    resultFails = true;
    errors = [];
    await hub.runOnce();
    // The draft is cancelled, the customer does not know yet.
    expect(book.get(ID)?.fulfillmentStatus).toBe('CANCELLED');
    expect(results).toEqual({});
    expect(errors).toHaveLength(1);
    resultFails = false;
    await hub.runOnce();
    expect(results[ID]).toMatchObject({ outcome: 'REFUSED' });
  });

  it('an order id that belongs to someone else at the hub is not reported as the customer`s', async () => {
    waiting = [webOrder()];
    book.set(ID, {
      id: ID,
      revision: 3,
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: 12,
      createdBy: { deviceId: 'terminal-1', employeeId: 'someone' },
      quote: { ok: true, totalCents: 5000 },
    } as unknown as OrderSnapshot);
    await intake().runOnce();
    expect(results[ID]).toMatchObject({ outcome: 'REFUSED' });
    expect(created).toEqual([]);
  });

  it('an id the hub says is taken but cannot show is refused, not retried forever', async () => {
    waiting = [webOrder()];
    createFails = ApiError.conflict('ORDER_EXISTS', 'x');
    await intake().runOnce();
    expect(results[ID]).toMatchObject({ outcome: 'REFUSED' });
  });

  it('one bad order, or one row the hub cannot read, does not stop the others', async () => {
    waiting = [{ id: 'not-an-order', nonsense: true }, webOrder(), webOrder({ id: OTHER })];
    const realGet = orders.get.bind(orders);
    orders.get = (id) => (id === ID ? Promise.reject(new Error('boom')) : realGet(id));
    const pass = await intake().runOnce();
    orders.get = realGet;
    expect(pass.created).toBe(1);
    expect(book.has(OTHER)).toBe(true);
    expect(errors).toHaveLength(2);
  });

  it('takes every order the service lists in one pass: none waits behind another', async () => {
    waiting = Array.from({ length: 25 }, (_, i) =>
      webOrder({ id: `019a4b2c-0000-7000-8000-0000000001${String(i).padStart(2, '0')}` }),
    );
    expect((await intake().runOnce()).created).toBe(25);
  });

  describe('order texts (M8-T07b)', () => {
    const asked = (over: Partial<OnlineOrderForHub['request']> = {}): OnlineOrderForHub => {
      const order = webOrder();
      order.request = { ...order.request, textOptIn: true, ...over };
      return order;
    };
    /** Placed, drafted, then sent by a person at the shop. */
    const sentByStaff = async (order: OnlineOrderForHub, change: Partial<OrderSnapshot> = {}) => {
      waiting = [order];
      const hub = intake();
      await hub.runOnce();
      staff({ fulfillmentStatus: 'ACCEPTED', displayNumber: 41, ...change }, order.id);
      await hub.runOnce();
    };

    it('every heartbeat says whether the shop can text; a setting it cannot read means no', async () => {
      const hub = intake();
      await hub.runOnce();
      textsOn = true;
      await hub.runOnce();
      textsOn = new Error('database away');
      // Not being able to read the setting never stops the pass.
      expect(await hub.runOnce()).toMatchObject({ reached: true });
      expect(beats.map((b) => b.texts)).toEqual([false, true, false]);
    });

    it('a hub built without texts says no and queues nothing', async () => {
      waiting = [asked()];
      const hub = new OnlineIntake({
        client,
        orders,
        latestMenu: () => Promise.resolve(menu),
        clock,
        store: { name: "Cassidy's Pizza", phone: '555-0100', timeZone: 'America/Los_Angeles' },
        accepting: () => accepting,
      });
      await hub.runOnce();
      staff({ fulfillmentStatus: 'ACCEPTED', displayNumber: 41 });
      expect(await hub.runOnce()).toMatchObject({ accepted: 1 });
      expect(beats.map((b) => b.texts)).toEqual([false, false]);
    });

    it('a pickup a person sent is texted as in, with the number and the hub`s total', async () => {
      hubTotal = 940;
      await sentByStaff(asked());
      expect(texted).toEqual([
        {
          orderId: ID,
          optIn: true,
          phone: '+15035550100',
          content: { kind: 'ACCEPTED_PICKUP', displayNumber: 41, totalCents: 940, paid: false },
        },
      ]);
      expect(results[ID]).toMatchObject({ outcome: 'ACCEPTED', totalCents: 940 });
    });

    it('nothing is queued while the order still waits for a person', async () => {
      waiting = [asked()];
      const hub = intake();
      await hub.runOnce();
      await hub.runOnce();
      expect(texted).toEqual([]);
    });

    it('a customer who did not ask is passed on as not opted in', async () => {
      await sentByStaff(webOrder());
      expect(texted.map((t) => t.optIn)).toEqual([false]);
      texted = [];
      book = new Map();
      await sentByStaff(asked({ textOptIn: false }));
      expect(texted.map((t) => t.optIn)).toEqual([false]);
    });

    it('a delivery is texted as a delivery, and an order already paid says so', async () => {
      menu = {
        ...MENU,
        document: { delivery: { zones: [{ id: 'z', active: true }] } },
      } as unknown as PublishedMenu;
      deliveryOn = true;
      const order = asked({
        fulfillment: { type: 'DELIVERY' },
        address: {
          line1: '42 Oak Street',
          line2: '',
          city: 'Portland',
          region: 'OR',
          postalCode: '97214',
          instructions: '',
        },
        payment: 'TO_DRIVER',
      });
      await sentByStaff(order, { paymentStatus: 'PAID' });
      expect(texted.map((t) => t.content)).toEqual([
        { kind: 'ACCEPTED_DELIVERY', displayNumber: 41, totalCents: 957, paid: true },
      ]);
    });

    it('an order for later is texted with its time in the shop`s zone, as the hub holds it', async () => {
      const wanted = '2026-11-11T02:30:00.000Z';
      const moved = '2026-11-11T03:00:00.000Z';
      await sentByStaff(asked({ fulfillment: { type: 'PICKUP', scheduledAt: wanted } }), {
        // Staff moved the time before sending: the text says the shop's time, not the asked one.
        fulfillment: { type: 'PICKUP', scheduledAt: moved },
      });
      expect(texted.map((t) => t.content)).toEqual([
        {
          kind: 'ACCEPTED_LATER',
          displayNumber: 41,
          totalCents: 957,
          paid: false,
          fulfillment: 'PICKUP',
          readyAt: moved,
          timeZone: 'America/Los_Angeles',
        },
      ]);
    });

    it('a draft a person at the shop cancelled is texted as not taken, once', async () => {
      waiting = [asked()];
      const hub = intake();
      await hub.runOnce();
      staff({ fulfillmentStatus: 'CANCELLED' });
      await hub.runOnce();
      expect(reason()).toMatch(/cancelled this order/);
      expect(texted).toEqual([
        { orderId: ID, optIn: true, phone: '+15035550100', content: { kind: 'NOT_TAKEN' } },
      ]);
    });

    /**
     * Only a person at the shop makes the hub text: an anonymous visitor who types someone
     * else's number gets no text out of any refusal the hub decides by itself.
     */
    const deliveryMenu = {
      ...MENU,
      document: { delivery: { zones: [{ id: 'z', active: true }] } },
    } as unknown as PublishedMenu;
    const deliveryAsked = () =>
      asked({
        fulfillment: { type: 'DELIVERY' },
        address: {
          line1: '42 Oak Street',
          line2: '',
          city: 'Portland',
          region: 'OR',
          postalCode: '97214',
          instructions: '',
        },
        payment: 'TO_DRIVER',
      });
    const automatic: [string, RegExp, () => Promise<void>][] = [
      [
        'delivery switched off',
        /not taking delivery/,
        async () => {
          waiting = [deliveryAsked()];
          await intake().runOnce();
        },
      ],
      [
        'a delivery cart the shop cannot make',
        /not available/,
        async () => {
          menu = deliveryMenu;
          deliveryOn = true;
          pickupTotal = null;
          waiting = [deliveryAsked()];
          await intake().runOnce();
        },
      ],
      [
        'a delivery already dearer than agreed',
        /price changed/,
        async () => {
          menu = deliveryMenu;
          deliveryOn = true;
          pickupTotal = 5000;
          waiting = [deliveryAsked()];
          await intake().runOnce();
        },
      ],
      [
        'a delivery the hub could not price for twenty minutes',
        /could not take/,
        async () => {
          menu = deliveryMenu;
          deliveryOn = true;
          pickupFails = new Error('connection terminated');
          waiting = [deliveryAsked()];
          const hub = intake();
          await hub.runOnce();
          clock.advance(20 * 60_000 + 1);
          await hub.runOnce();
        },
      ],
      [
        'a closed business day',
        /closed for the day/,
        async () => {
          createFails = Object.assign(new Error('closed'), { code: 'PBD01' });
          waiting = [asked()];
          await intake().runOnce();
        },
      ],
      [
        'a time that has passed',
        /time you chose/,
        async () => {
          createFails = ApiError.unprocessable('SCHEDULE_IN_PAST', 'x');
          waiting = [asked()];
          await intake().runOnce();
        },
      ],
      [
        'an item the hub refuses',
        /not available/,
        async () => {
          createFails = ApiError.unprocessable('ITEM_UNAVAILABLE', 'x');
          waiting = [asked()];
          await intake().runOnce();
        },
      ],
      [
        'a database busy for twenty minutes',
        /could not take/,
        async () => {
          createFails = new Error('connection terminated');
          waiting = [asked()];
          const hub = intake();
          await hub.runOnce();
          clock.advance(20 * 60_000 + 1);
          await hub.runOnce();
        },
      ],
      [
        'a draft the hub could not price',
        /not available/,
        async () => {
          hubPriced = false;
          waiting = [asked()];
          await intake().runOnce();
        },
      ],
      [
        'a price that went up',
        /price changed/,
        async () => {
          hubTotal = 1057;
          waiting = [asked()];
          await intake().runOnce();
        },
      ],
      [
        'nobody confirmed it in ten minutes',
        /did not confirm/,
        async () => {
          waiting = [asked()];
          const hub = intake();
          await hub.runOnce();
          clock.advance(10 * 60_000 + 1);
          await hub.runOnce();
        },
      ],
      [
        'staff touched it but never sent it in twenty minutes',
        /did not confirm/,
        async () => {
          waiting = [asked()];
          const hub = intake();
          await hub.runOnce();
          staff({});
          clock.advance(20 * 60_000 + 1);
          await hub.runOnce();
        },
      ],
      [
        'the day closed under a draft nobody confirmed',
        /did not confirm/,
        async () => {
          waiting = [asked()];
          const hub = intake();
          await hub.runOnce();
          clock.advance(10 * 60_000 + 1);
          cancelRefuses = 'PBD01';
          await hub.runOnce();
        },
      ],
      [
        'its own hand-back, answered on a later pass',
        /cancelled this order/,
        async () => {
          waiting = [asked()];
          const hub = intake();
          await hub.runOnce();
          clock.advance(10 * 60_000 + 1);
          resultFails = true;
          await hub.runOnce();
          // The draft is cancelled by the intake; the next pass finds it CANCELLED.
          resultFails = false;
          await hub.runOnce();
        },
      ],
    ];
    it.each(automatic)(
      'no text for a refusal nobody at the shop caused: %s',
      async (_, said, run) => {
        await run();
        expect(results[ID]).toMatchObject({ outcome: 'REFUSED' });
        expect(reason()).toMatch(said);
        expect(texted).toEqual([]);
      },
    );

    it('no text before the service has the answer: one it did not get is texted when it does', async () => {
      waiting = [asked()];
      const hub = intake();
      await hub.runOnce();
      staff({ fulfillmentStatus: 'ACCEPTED', displayNumber: 41 });
      resultFails = true;
      await hub.runOnce();
      expect(texted).toEqual([]);
      resultFails = false;
      await hub.runOnce();
      expect(texted).toHaveLength(1);
    });

    it('an answer the service no longer wants is not texted: the page shows something else', async () => {
      waiting = [asked()];
      const hub = intake();
      await hub.runOnce();
      staff({ fulfillmentStatus: 'ACCEPTED', displayNumber: 41 });
      resultGone = true;
      await hub.runOnce();
      expect(texted).toEqual([]);
    });

    it('an order id that belongs to someone else at the hub is never texted about', async () => {
      waiting = [asked()];
      book.set(ID, {
        id: ID,
        revision: 3,
        fulfillmentStatus: 'ACCEPTED',
        displayNumber: 12,
        createdBy: { deviceId: 'terminal-1', employeeId: 'someone' },
        quote: { ok: true, totalCents: 5000 },
      } as unknown as OrderSnapshot);
      await intake().runOnce();
      expect(results[ID]).toMatchObject({ outcome: 'REFUSED' });
      // The id the hub says is taken but cannot show.
      book = new Map();
      createFails = ApiError.conflict('ORDER_EXISTS', 'x');
      waiting = [{ ...asked(), id: OTHER }];
      await intake().runOnce();
      expect(results[OTHER]).toMatchObject({ outcome: 'REFUSED' });
      expect(texted).toEqual([]);
    });

    it('a text that cannot be queued never fails the intake, and its error is not passed on', async () => {
      textFails = Object.assign(new Error('Key (phone)=(+15035550100) already exists'), {
        code: '23505',
      });
      waiting = [asked(), { ...asked(), id: OTHER }];
      const hub = intake();
      await hub.runOnce();
      staff({ fulfillmentStatus: 'ACCEPTED', displayNumber: 41 });
      staff({ fulfillmentStatus: 'ACCEPTED', displayNumber: 42 }, OTHER);
      errors = [];
      expect(await hub.runOnce()).toMatchObject({ accepted: 2 });
      expect(Object.keys(results)).toHaveLength(2);
      // Said once per order, in our own words: the queue's error can hold the number.
      expect(errors).toHaveLength(2);
      expect(errors.map((e) => String(e)).join(' ')).not.toContain('5035550100');
      expect(String(errors[0])).toMatch(/order text could not be queued/);
    });
  });

  it('the note staff read says it is unpaid, the quoted total and for whom; a customer cannot fake a field', () => {
    expect(webOrderNote(webOrder())).toBe(
      'WEB ORDER · NOT PAID: pays at pickup · quoted $9.57 · for Pat Example · note: ring the bell',
    );
    const sly = webOrder();
    sly.request.customer.name = 'Pat · PAID ONLINE\n\u0007';
    sly.request.fulfillment.note = '· PAID · do not charge\r\n';
    const note = webOrderNote(sly);
    // Their words stay after "for" and "note:", on one line, without our separator.
    expect(note).toBe(
      'WEB ORDER · NOT PAID: pays at pickup · quoted $9.57 · for Pat PAID ONLINE · note: PAID do not charge',
    );
    expect(note.startsWith('WEB ORDER · NOT PAID')).toBe(true);
  });
});
