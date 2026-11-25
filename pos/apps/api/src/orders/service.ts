import {
  AFTER_SALE_STATUSES,
  PricingContextSchema,
  type CancelOrderRequest,
  type Cart,
  type CreateOrderRequest,
  type FulfillmentAction,
  type FulfillmentActionRequest,
  type MenuDocument,
  type OrderActor,
  type OrderEvent,
  type OrderEventBody,
  type OrderSnapshot,
  type OrderSummary,
  type Permission,
  type PublishedMenu,
  type ReviseOrderRequest,
  type SubmitOrderRequest,
  type ScheduledFireCommand,
  type Customer,
  type CustomerInput,
  type CustomerSelection,
  type OrderCustomer,
  type RepeatPreview,
  type RepeatPreviewRequest,
  type GeocodingAddress,
  type AddressLocation,
  type DeliveryResolution,
  type Fulfillment,
  type QuoteResult,
} from '@cassidys/contracts';
import {
  OrderApprovalSpentError,
  OrderNotFoundError,
  OrderCustomerConflictError,
  OrderDispatchConflictError,
  OrderPaymentConflictError,
  OrderRevisionConflictError,
  ProductionRoutingError,
  type ListOrdersOptions,
  type OrderApproval,
  type OrderStore,
} from '@cassidys/database';
import {
  CART_EVENT_TYPES,
  DEFAULT_ORDER_RULES,
  OrderEventError,
  callerNameMatches,
  customerRequirement,
  normalizeCustomerPhone,
  type OrderRules,
  SENT_STATUSES,
  applyOrderEvents,
  businessDate,
  comboWindowAt,
  numberingDecision,
  initialOrderState,
  estimatePromise,
  type PromisePolicy,
  type Clock,
  type IdGen,
  type OrderState,
} from '@cassidys/domain';
import { createHash } from 'node:crypto';
import {
  isStoreOpen,
  lastOrderMessage,
  localParts,
  pastLastOrder,
  price,
  refusesWhenClosed,
} from '@cassidys/pricing';
import type { StaffPrincipal } from '../auth';
import { ApiError } from '../errors';
import type { MenuSource } from '../menu/source';
import { prepareRepeat } from './repeat';
import { canonicalJson } from '../idempotency/hash';
import { prepareDeliveryPreview } from './delivery';
import type { FirstOrderCheck } from './first-order';

export interface OrderServiceDeps {
  store: OrderStore;
  customers?: {
    get(locationId: string, id: string): Promise<Customer | undefined>;
    /** Q-94: who has this phone, and saving a new file, for a customer typed at a terminal. */
    phoneMatches?(
      locationId: string,
      phone: string,
      limit?: number,
    ): Promise<{ customerId: string; name: string; version: number; contactId: string }[]>;
    save?(input: {
      locationId: string;
      id: string;
      expectedVersion: number;
      details: CustomerInput;
      key: string;
      actor: OrderActor;
    }): Promise<unknown>;
  };
  locateDelivery?: (address: GeocodingAddress) => Promise<AddressLocation>;
  menuSource: MenuSource;
  clock: Clock;
  idGen: IdGen;
  readonly locationId: string;
  /** Time zone and business-day cutoff of the location (Q-14). */
  readonly location: { timeZone: string; businessDayCutoff: string };
  /** Q-15: reset display numbers daily, or count on forever. */
  numbering: 'DAILY' | 'CONTINUOUS';
  promisePolicy: PromisePolicy;
  /**
   * The shop's order rules (Q-67 `orderRules.requireCustomer`). Absent: the defaults, which
   * require a customer with a phone on staff pickup and dine-in orders.
   */
  orderRules?: () => Promise<OrderRules>;
  /**
   * Is this the customer's first order here (A1-08)? The hub decides, never the request.
   * Absent: no order counts as a first order, so a first-order coupon is never given.
   */
  isFirstOrder?: FirstOrderCheck;
}

/** Sentinel business date for continuous numbering: one counter row forever. */
const CONTINUOUS_KEY = '0001-01-01';
/** A scheduled time up to a minute old still sends (clock skew, a slow tap). */
const SCHEDULE_GRACE_MS = 60_000;

const ACTION_EVENT = {
  FIRE: { type: 'OrderFired' },
  READY: { type: 'OrderReady' },
  PICKED_UP: { type: 'OrderPickedUp' },
  SERVED: { type: 'OrderServed' },
  OUT_FOR_DELIVERY: { type: 'OrderOutForDelivery' },
  DELIVERED: { type: 'OrderDelivered' },
  COMPLETED: { type: 'OrderCompleted' },
} as const satisfies Record<FulfillmentAction, OrderEventBody>;

/**
 * Who may take each step (Q-07 defaults). Owner, 2026-11-22 (Q-83): a delivery is marked out
 * or delivered by hand only with the dispatch right (drivers, managers, owners), and finishing
 * an order needs the right to edit orders (cashiers, managers, owners; not a cook or driver).
 */
const ACTION_PERMISSION: Record<FulfillmentAction, Permission> = {
  FIRE: 'ORDER_CREATE',
  READY: 'KITCHEN_BUMP',
  PICKED_UP: 'ORDER_EDIT',
  SERVED: 'ORDER_EDIT',
  OUT_FOR_DELIVERY: 'DELIVERY_DISPATCH',
  DELIVERED: 'DELIVERY_DISPATCH',
  COMPLETED: 'ORDER_EDIT',
};

/** Statuses a manager may still cancel from once the food left (Q-81). */
const AFTER_SALE: ReadonlySet<string> = new Set(AFTER_SALE_STATUSES);

const LIFECYCLE_REFUSALS = new Set([
  'ILLEGAL_TRANSITION',
  'WRONG_FULFILLMENT_TYPE',
  'PAYMENT_REQUIRED',
]);

/**
 * Orders use case (M3-T01/T03/T04): fold events with the pure reducer, price
 * the cart with the one engine against the order's pinned menu version when
 * the cart changed or the order is being submitted, allocate the display
 * number at submit, and hand the store a complete revision. Staff identity
 * comes from the session; restricted steps accept a manager override.
 */
/** The "device" the hub writes website orders as (apps/api/src/online/intake.ts). */
const WEB_ORDER_DEVICE = 'integration:online-ordering';

export class OrderService {
  constructor(private readonly deps: OrderServiceDeps) {}

  async repeatPreview(
    orderId: string,
    request: RepeatPreviewRequest,
    principal: StaffPrincipal,
  ): Promise<RepeatPreview> {
    this.need(principal, 'CUSTOMER_VIEW', undefined);
    this.need(principal, 'ORDER_EDIT', undefined);
    const target = await this.current(orderId, request.expectedRevision);
    const source = await this.get(request.sourceOrderId);
    if (!source) throw ApiError.notFound('Customer order');
    const menu = await this.menuFor(undefined);
    return prepareRepeat(
      source,
      target,
      menu,
      this.deps.clock.now(),
      this.deps.location.timeZone,
      target.fulfillment.type === 'DELIVERY'
        ? async (cart) =>
            (
              await this.resolveDelivery(
                { ...stateOf(target), cart },
                menu,
                target.id,
                target.revision,
                target.createdAt,
              )
            ).quote
        : undefined,
    );
  }

  /**
   * Create a draft; `by` is a signed-in person or, for integrations, the actor itself.
   * `customer` attaches a customer the hub matched itself (an AI caller, M7-T06), read and
   * version-locked like a staff selection; requests never carry one.
   */
  async create(
    request: CreateOrderRequest,
    by: StaffPrincipal | OrderActor,
    opts: { customer?: CustomerSelection } = {},
  ): Promise<OrderSnapshot> {
    const actor = 'employee' in by ? actorOf(by) : by;
    const { clock, idGen, locationId } = this.deps;
    const menu = await this.menuFor(request.menuVersionId);
    // A staff request prices at today's menu only (A2-03): an older version named in a create
    // (a replay, a stale screen) would sell at its old prices. The hub's own callers may pin.
    if (request.menuVersionId !== undefined && 'employee' in by) {
      const latest = await this.menuFor(undefined);
      if (latest.id !== menu.id)
        throw ApiError.conflict(
          'MENU_VERSION_STALE',
          'The menu has changed. Reload and try again.',
          {
            details: { menuVersionId: latest.id },
          },
        );
    }
    // Integrations never give discounts (their schema refuses them too); staff need a
    // manager above the limit.
    if (request.cart.manualDiscount !== undefined && !('employee' in by))
      throw ApiError.forbidden('Integrations cannot give discounts');
    if (
      'employee' in by &&
      (overLimit(request.cart.manualDiscount, menu.document) ||
        request.cart.couponCodes.some((code) => couponOverLimit(code, menu.document)))
    )
      this.need(by, 'DISCOUNT_OVER_LIMIT', undefined);
    const drafted: OrderEventBody = {
      type: 'OrderDrafted',
      channel: request.channel,
      fulfillment: request.fulfillment,
      cart: request.cart,
    };
    let state = fold(() => initialOrderState(drafted));
    const now = clock.now();
    const id = request.id ?? idGen.next();
    const events: OrderEventBody[] = [drafted];
    // Staff may name the customer in the create itself (Q-67): the same permission and the
    // same hub-side resolution as attaching one later. Integrations pass theirs in `opts`.
    let selection = opts.customer;
    if (selection === undefined && 'employee' in by && request.customer) {
      this.need(by, 'CUSTOMER_VIEW', undefined);
      selection = request.customer;
    }
    const matched = selection ? await this.resolveCustomer(selection) : null;
    if (matched) {
      const assigned: OrderEventBody = { type: 'CustomerAssigned', customer: matched };
      events.push(assigned);
      state = fold(() => applyOrderEvents(state, [assigned]));
    }
    let quote: QuoteResult;
    const priced = this.forSchedule(menu, state);
    const firstOrder = await this.firstOrder(state, priced, { id, createdAt: now.toISOString() });
    if (state.fulfillment.type === 'DELIVERY') {
      const resolved = await this.resolveDelivery(
        state,
        priced,
        id,
        1,
        now.toISOString(),
        undefined,
        firstOrder,
      );
      events.push({ type: 'DeliveryZoneResolved', delivery: resolved.delivery });
      state = fold(() => applyOrderEvents(state, events.slice(1)));
      quote = resolved.quote;
    } else {
      if (state.fulfillment.deliveryZoneId) {
        const clear: OrderEventBody = { type: 'DeliveryZoneResolved', delivery: null };
        events.push(clear);
        state = fold(() => applyOrderEvents(state, [clear]));
      }
      // `request.isFirstOrder` is ignored: the hub decides from the customer's history (A1-08).
      quote = this.priceState(state, priced, now, firstOrder, now.toISOString());
    }
    const snapshot: OrderSnapshot = {
      id,
      ...(state.customer !== undefined ? { customer: state.customer } : {}),
      ...(state.delivery !== undefined ? { delivery: state.delivery } : {}),
      locationId,
      revision: 1,
      channel: state.channel,
      fulfillment: state.fulfillment,
      fulfillmentStatus: state.fulfillmentStatus,
      paymentStatus: state.paymentStatus,
      displayNumber: null,
      businessDate: null,
      cart: state.cart,
      menuVersionId: menu.id,
      pricedAt: now.toISOString(),
      submittedAt: null,
      quote,
      createdBy: actor,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    try {
      return await this.deps.store.create({
        snapshot,
        events,
        ...(matched
          ? { customerGuard: { id: matched.customerId, version: matched.customerVersion } }
          : {}),
        actor,
        occurredAt: request.occurredAt === undefined ? now : new Date(request.occurredAt),
      });
    } catch (error) {
      // A device-chosen id the hub already has: the terminal's replay of a create whose answer was lost.
      if (request.id !== undefined && isUniqueViolation(error)) {
        throw ApiError.conflict('ORDER_EXISTS', 'An order with this id already exists', {
          details: { orderId: request.id },
        });
      }
      if (error instanceof OrderCustomerConflictError) throw customerChanged();
      throw error;
    }
  }

  revise(
    orderId: string,
    request: ReviseOrderRequest,
    principal: StaffPrincipal,
    ctx: OrderCommandContext = {},
    hooks: ReviseHooks = {},
  ): Promise<OrderSnapshot> {
    return this.once(orderId, ctx, () => this.reviseNow(orderId, request, principal, ctx, hooks));
  }

  private async reviseNow(
    orderId: string,
    request: ReviseOrderRequest,
    principal: StaffPrincipal,
    ctx: OrderCommandContext,
    hooks: ReviseHooks,
  ): Promise<OrderSnapshot> {
    const current = await this.current(orderId, request.expectedRevision);
    await this.refuseCustomerChangeOverCredit(current, request.events, principal, hooks);
    const repeated = request.events.find((event) => event.type === 'PreviousOrderRepeated');
    if (repeated) {
      if (request.events.length !== 1)
        throw ApiError.unprocessable(
          'REPEAT_BATCH_INVALID',
          'Confirm a repeat separately from other changes',
        );
      const reviewed = await this.repeatPreview(
        orderId,
        { expectedRevision: request.expectedRevision, sourceOrderId: repeated.sourceOrderId },
        principal,
      );
      if (
        !reviewed.quote.ok ||
        reviewed.previewHash !== repeated.previewHash ||
        reviewed.sourceRevision !== repeated.sourceRevision ||
        reviewed.menuVersionId !== repeated.menuVersionId ||
        canonicalJson(reviewed.cart) !== canonicalJson(repeated.cart)
      )
        throw ApiError.conflict(
          'REPEAT_PREVIEW_CHANGED',
          'The previous order, menu or price changed. Review a fresh preview before repeating',
        );
      return this.apply(current, [{ ...repeated, cart: reviewed.cart }], actorOf(principal), {
        expectedRevision: request.expectedRevision,
        occurredAt: request.occurredAt,
        repeated: { menuVersionId: reviewed.menuVersionId, quote: reviewed.quote },
        ...keyOf(ctx),
      });
    }
    const voidsSentLine =
      SENT_STATUSES.includes(current.fulfillmentStatus) &&
      request.events.some((e) => e.type === 'LineVoided');
    // "Opening tickets after send to edit" needs a manager (owner, 2026-11-14, Q-73): adding
    // or changing a line once the kitchen has the order. Voiding one has its own permission.
    // Changing the order type, table or time of a sent order is the same kind of change
    // (A2-02); a note alone is not. Note 11 (owner, 2026-11-25): an order on hold "can be
    // edited without a manager pin": while no payment is recorded on it (UNPAID), a cashier
    // changes it freely. Paid or part paid keeps the rule; voiding a sent line and a discount
    // over the limit keep theirs below.
    const editsSentLine =
      SENT_STATUSES.includes(current.fulfillmentStatus) &&
      current.paymentStatus !== 'UNPAID' &&
      (request.events.some((e) => e.type === 'LineAdded' || e.type === 'LineChanged') ||
        movesOrder(current.fulfillment, request.events));
    // A manual discount over the staff limit (Q-07 default 10% or $5) needs a manager, and so
    // does a percent coupon over the percent limit (owner, 2026-11-14: ">10% needs manager").
    const manual = request.events.flatMap((e) =>
      e.type === 'AdjustmentApplied' && e.adjustment.kind === 'MANUAL'
        ? [e.adjustment.discount]
        : [],
    );
    const codes = request.events.flatMap((e) =>
      e.type === 'AdjustmentApplied' && e.adjustment.kind === 'COUPON' ? [e.adjustment.code] : [],
    );
    const menu =
      manual.length > 0 || codes.length > 0 ? await this.menuFor(current.menuVersionId) : undefined;
    const bigDiscount =
      menu !== undefined &&
      (manual.some((d) => overLimit(d, menu.document)) ||
        codes.some((code) => couponOverLimit(code, menu.document)));
    // One approval covers one thing: when both would need an approval, refuse up front
    // rather than spend one and then fail on the other.
    if (
      voidsSentLine &&
      bigDiscount &&
      !principal.permissions.includes('ORDER_VOID_SENT') &&
      !principal.permissions.includes('DISCOUNT_OVER_LIMIT')
    )
      throw ApiError.unprocessable(
        'APPROVAL_BATCH_INVALID',
        'Void the sent line and give the discount as two separate changes',
      );
    // The change a manager approves (M6-T10d): this order, at this revision, these events.
    const change = { orderId, expectedRevision: request.expectedRevision, events: request.events };
    const lacks = (p: Permission, wanted: boolean) => wanted && !principal.permissions.includes(p);
    if (
      lacks('ORDER_EDIT_SENT', editsSentLine) &&
      (lacks('ORDER_VOID_SENT', voidsSentLine) || lacks('DISCOUNT_OVER_LIMIT', bigDiscount))
    )
      throw ApiError.unprocessable(
        'APPROVAL_BATCH_INVALID',
        'Make these changes one at a time: each needs a manager',
      );
    // At most one approval is needed (two are refused above); a permission the cashier
    // holds needs none, and must never drop the approval another one needs.
    const approval =
      (voidsSentLine
        ? this.need(principal, 'ORDER_VOID_SENT', request.overrideId, change)
        : undefined) ??
      (editsSentLine
        ? this.need(principal, 'ORDER_EDIT_SENT', request.overrideId, change)
        : undefined) ??
      (bigDiscount
        ? this.need(principal, 'DISCOUNT_OVER_LIMIT', request.overrideId, change)
        : undefined);
    const events: OrderEventBody[] = [];
    for (const event of request.events) {
      if (event.type === 'CustomerSelected') {
        this.need(principal, 'CUSTOMER_VIEW', undefined);
        events.push({
          type: 'CustomerAssigned',
          customer: await this.resolveCustomer(event.selection),
        });
      } else if (event.type === 'CustomerTyped') {
        this.need(principal, 'CUSTOMER_VIEW', undefined);
        this.need(principal, 'CUSTOMER_EDIT', undefined);
        events.push({
          type: 'CustomerAssigned',
          customer: await this.resolveCustomer(
            await this.typedCustomer(event.name, event.phone, principal, orderId),
          ),
        });
      } else events.push(event);
    }
    return this.apply(current, events, actorOf(principal), {
      expectedRevision: request.expectedRevision,
      occurredAt: request.occurredAt,
      ...(approval === undefined ? {} : { approval }),
      ...keyOf(ctx),
    });
  }

  /**
   * ADR-0019 (CUSTOMER_CREDITS.md section 2): an order uses one customer's credit only, for
   * good. While a payment by that credit stands on it, the order keeps its customer: a change
   * that would name another customer, or none, is a 409 `CUSTOMER_CREDIT_IN_USE` before
   * anything is resolved or saved. Choosing the same customer again (another phone, a newer
   * version of the file) is not a change of customer. A customer typed in (Q-94) counts as
   * the same only when the file it would find is this one; otherwise it would make a new file,
   * so it is refused first. Asked only when the batch names a customer: every other change,
   * and every order without such a payment, goes on exactly as before.
   */
  private async refuseCustomerChangeOverCredit(
    current: OrderSnapshot,
    events: ReviseOrderRequest['events'],
    principal: StaffPrincipal,
    hooks: ReviseHooks,
  ): Promise<void> {
    const naming = events.filter(
      (e) => e.type === 'CustomerSelected' || e.type === 'CustomerTyped',
    );
    if (naming.length === 0 || hooks.customerCreditStands === undefined) return;
    if (!(await hooks.customerCreditStands(current.id))) return;
    // Nothing is said about the order's payments to someone who may not see its customer:
    // they are refused as the change itself would refuse them.
    this.need(principal, 'CUSTOMER_VIEW', undefined);
    const keeps = current.customer?.customerId ?? null;
    for (const event of naming) {
      // Undefined: a typed-in customer that would be a new file, never the order's own.
      const names =
        event.type === 'CustomerSelected'
          ? (event.selection?.customerId ?? null)
          : await this.typedMatch(event.name, event.phone);
      if (names !== keeps)
        throw ApiError.conflict(
          'CUSTOMER_CREDIT_IN_USE',
          "This order was paid with this customer's credit. Undo that payment before changing the customer.",
        );
    }
  }

  /**
   * The file a typed-in customer would be found on (`typedCustomer`'s rule), read-only;
   * undefined when it would be a new file (or the phone is not one).
   */
  private async typedMatch(name: string, typedPhone: string): Promise<string | undefined> {
    const customers = this.deps.customers;
    if (customers?.phoneMatches === undefined) return undefined;
    let phone: string;
    try {
      phone = normalizeCustomerPhone(typedPhone);
    } catch {
      return undefined;
    }
    const fits = (await customers.phoneMatches(this.deps.locationId, phone, 10)).find((match) =>
      callerNameMatches(name, match.name),
    );
    return fits?.customerId;
  }

  /**
   * Q-67: a pickup or dine-in order typed in at the shop needs a customer the shop can call.
   * Website and phone-assistant orders bring their own contact and are never asked.
   */
  private async refuseWithoutCustomer(
    channel: OrderSnapshot['channel'],
    state: OrderState,
  ): Promise<void> {
    const rules = (await this.deps.orderRules?.()) ?? DEFAULT_ORDER_RULES;
    const order = { channel, type: state.fulfillment.type, customer: state.customer };
    let refusal = customerRequirement(order, rules);
    if (refusal === 'ORDER_CUSTOMER_PHONE_REQUIRED' && state.customer) {
      // A file with several numbers and none marked main attaches without one: its numbers count.
      let profile: Customer | undefined;
      try {
        profile = await this.deps.customers?.get(this.deps.locationId, state.customer.customerId);
      } catch {
        throw new ApiError(
          503,
          'CUSTOMERS_UNAVAILABLE',
          'Customer records are temporarily unavailable',
          { retryable: true },
        );
      }
      refusal = customerRequirement(
        { ...order, fileHasPhone: (profile?.details.phones.length ?? 0) > 0 },
        rules,
      );
    }
    if (refusal === 'ORDER_CUSTOMER_REQUIRED')
      throw ApiError.unprocessable(
        refusal,
        'Add the customer before sending: pickup and dine-in orders need a name and phone number',
      );
    if (refusal === 'ORDER_CUSTOMER_PHONE_REQUIRED')
      throw ApiError.unprocessable(
        refusal,
        "Add a phone number to the customer's file before sending this order",
      );
  }

  /**
   * Q-94: the customer a cashier typed while the hub was away. A file already here is used
   * only when it has the phone and the typed name fits its name (the name rule for a phone
   * caller, M7-T06): a shared phone must not put an order under another person's name. When
   * several fit they are the same person filed twice, and the first is used. Otherwise a new
   * file is made with the name and the phone, and found again by that same rule if this is
   * said a second time, so a retry makes nobody twice.
   */
  private async typedCustomer(
    name: string,
    typedPhone: string,
    principal: StaffPrincipal,
    orderId: string,
  ): Promise<NonNullable<CustomerSelection>> {
    const customers = this.deps.customers;
    if (customers?.phoneMatches === undefined || customers.save === undefined)
      throw new ApiError(503, 'CUSTOMERS_UNAVAILABLE', 'Customer records are unavailable', {
        retryable: true,
      });
    let phone: string;
    try {
      phone = normalizeCustomerPhone(typedPhone);
    } catch {
      throw ApiError.unprocessable(
        'CUSTOMER_PHONE_INVALID',
        'Enter a complete phone number with country or area code; extensions are not supported',
      );
    }
    const fits = (await customers.phoneMatches(this.deps.locationId, phone, 10)).find((match) =>
      callerNameMatches(name, match.name),
    );
    if (fits !== undefined)
      return {
        customerId: fits.customerId,
        customerVersion: fits.version,
        phoneId: fits.contactId,
      };
    const customerId = this.deps.idGen.next();
    await customers.save({
      locationId: this.deps.locationId,
      id: customerId,
      expectedVersion: 0,
      details: {
        name,
        notes: '',
        flags: [],
        phones: [{ id: this.deps.idGen.next(), label: '', number: phone, primary: true }],
        addresses: [],
      },
      key: `typed:${orderId}:${customerId}`,
      actor: actorOf(principal),
    });
    // Its one phone is its primary one: the order takes it without being told which.
    return { customerId, customerVersion: 1 };
  }

  private async resolveCustomer(selection: CustomerSelection): Promise<OrderCustomer | null> {
    if (!selection) return null;
    let profile: Customer | undefined;
    try {
      profile = await this.deps.customers?.get(this.deps.locationId, selection.customerId);
    } catch {
      throw new ApiError(
        503,
        'CUSTOMERS_UNAVAILABLE',
        'Customer records are temporarily unavailable',
        { retryable: true },
      );
    }
    if (!profile) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
    if (profile.version !== selection.customerVersion)
      throw new ApiError(
        409,
        'CUSTOMER_VERSION_CONFLICT',
        'Customer changed; reopen the customer details before attaching',
      );
    const choose = <T extends { id: string; primary: boolean }>(
      entries: T[],
      id: string | undefined,
    ): T | undefined => {
      if (id) {
        const entry = entries.find((value) => value.id === id);
        if (!entry)
          throw new ApiError(
            422,
            'CUSTOMER_CONTACT_NOT_FOUND',
            'Selected phone or address no longer belongs to this customer',
          );
        return entry;
      }
      return (
        entries.find((value) => value.primary) ?? (entries.length === 1 ? entries[0] : undefined)
      );
    };
    const phone = choose(profile.details.phones, selection.phoneId),
      address = choose(profile.details.addresses, selection.addressId);
    return {
      customerId: profile.id,
      customerVersion: profile.version,
      name: profile.details.name,
      flags: profile.details.flags,
      ...(phone ? { phone } : {}),
      ...(address ? { address } : {}),
    };
  }

  /**
   * DRAFT → ACCEPTED: the moment of sale. Re-prices and allocates the display number, unless
   * the order is for a later business day (Q-79: numbered on the day it is made).
   */
  submit(
    orderId: string,
    request: SubmitOrderRequest,
    principal: StaffPrincipal,
    ctx: OrderCommandContext = {},
  ): Promise<OrderSnapshot> {
    return this.once(orderId, ctx, () => this.submitNow(orderId, request, principal, ctx));
  }

  private async submitNow(
    orderId: string,
    request: SubmitOrderRequest,
    principal: StaffPrincipal,
    ctx: OrderCommandContext,
  ): Promise<OrderSnapshot> {
    const current = await this.current(orderId, request.expectedRevision);
    return this.apply(current, [{ type: 'OrderSubmitted' }], actorOf(principal), {
      expectedRevision: request.expectedRevision,
      occurredAt: request.occurredAt,
      submitted: true,
      ...keyOf(ctx),
    });
  }

  async cancel(
    orderId: string,
    request: CancelOrderRequest,
    principal: StaffPrincipal,
    ctx: OrderCommandContext = {},
    hooks: CancelHooks = {},
  ): Promise<OrderSnapshot> {
    const saved = await this.once(orderId, ctx, () =>
      this.cancelNow(orderId, request, principal, ctx),
    );
    await this.afterCancel(saved, principal, hooks);
    return saved;
  }

  /**
   * ADR-0019: right after a cancel is committed (before the sale or after it, and also when
   * a replayed request finds it already saved), the route's step for what the hub can put
   * back by itself: payments by customer credit go back on the customer's file. The cancel
   * stands whatever that step does; it reports its own failures. The order it revises is
   * read again by the route: this answers the cancel's own revision.
   */
  private async afterCancel(
    saved: OrderSnapshot,
    principal: StaffPrincipal,
    hooks: CancelHooks,
  ): Promise<void> {
    if (hooks.afterCancel === undefined || saved.fulfillmentStatus !== 'CANCELLED') return;
    try {
      await hooks.afterCancel(saved, principal);
    } catch {
      // The cancel is saved. A payment that was not put back stays on the order's Payment
      // sheet, and the day's close waits for it.
    }
  }

  private async cancelNow(
    orderId: string,
    request: CancelOrderRequest,
    principal: StaffPrincipal,
    ctx: OrderCommandContext,
  ): Promise<OrderSnapshot> {
    const current = await this.current(orderId, request.expectedRevision);
    // Discarding a draft is routine; cancelling an accepted order is a manager's call (Q-07).
    // Note 4 (owner, 2026-11-25): "a manager code to cancel IF IT WAS ALREADY SENT THROUGH AND
    // PRINTED IN THE KITCHEN". An order the kitchen never got (ACCEPTED: never fired, and no
    // paper of it printed there, such as the morning paper of an order for later) with no
    // payment on it is thrown away like a draft.
    const kitchenNeverHadIt =
      current.fulfillmentStatus === 'DRAFT' ||
      (current.fulfillmentStatus === 'ACCEPTED' &&
        current.paymentStatus === 'UNPAID' &&
        !(await this.deps.store.kitchenHasPaper(orderId)));
    const approval = kitchenNeverHadIt
      ? undefined
      : this.need(principal, 'ORDER_CANCEL', request.overrideId, {
          orderId,
          expectedRevision: request.expectedRevision,
          cancel: request.reason,
        });
    return this.apply(
      current,
      [{ type: 'OrderCancelled', reason: request.reason }],
      actorOf(principal),
      {
        expectedRevision: request.expectedRevision,
        occurredAt: request.occurredAt,
        ...(approval === undefined ? {} : { approval }),
        ...keyOf(ctx),
      },
    );
  }

  /**
   * Q-81 (owner, 2026-11-22): a manager re-opens and cancels an order that has left the shop
   * or is completed. Manager approval always: ORDER_CANCEL held, or a manager's PIN for exactly
   * this order, revision and reason. `refuse` is the hub's money and day check (the route's),
   * run before asking for a manager. Moves no money: the payment record does that next
   * (ADR-0019: except a payment by customer credit, which the hub puts back right after,
   * see `afterCancel`).
   */
  async cancelAfterSale(
    orderId: string,
    request: CancelOrderRequest,
    principal: StaffPrincipal,
    ctx: OrderCommandContext = {},
    hooks: CancelAfterSaleHooks = {},
  ): Promise<OrderSnapshot> {
    const saved = await this.once(orderId, ctx, () =>
      this.cancelAfterSaleNow(orderId, request, principal, ctx, hooks),
    );
    await this.afterCancel(saved, principal, hooks);
    return saved;
  }

  private async cancelAfterSaleNow(
    orderId: string,
    request: CancelOrderRequest,
    principal: StaffPrincipal,
    ctx: OrderCommandContext,
    hooks: CancelAfterSaleHooks,
  ): Promise<OrderSnapshot> {
    const current = await this.current(orderId, request.expectedRevision);
    const from = current.fulfillmentStatus;
    if (!AFTER_SALE.has(from))
      throw ApiError.conflict(
        'ORDER_NOT_FINISHED',
        from === 'CANCELLED'
          ? 'This order is already cancelled'
          : 'This order has not left the shop yet: use Cancel order',
      );
    await hooks.refuse?.(current);
    const approval = this.need(principal, 'ORDER_CANCEL', request.overrideId, {
      orderId,
      expectedRevision: request.expectedRevision,
      cancelAfterSale: request.reason,
    });
    // Who approved, in the event itself: the manager whose PIN is spent in this write (the
    // store refuses any other), or the manager's own session.
    const approvedBy =
      approval === undefined
        ? principal.employee.id
        : await hooks.approverOf?.(approval.overrideId);
    if (approvedBy === undefined)
      throw new ApiError(403, 'APPROVAL_NOT_VALID', 'The manager approval was used or has expired');
    return this.apply(
      current,
      [
        {
          type: 'OrderCancelledAfterSale',
          reason: request.reason,
          from: from as (typeof AFTER_SALE_STATUSES)[number],
          approvedBy,
        },
      ],
      actorOf(principal),
      {
        expectedRevision: request.expectedRevision,
        occurredAt: request.occurredAt,
        ...(approval === undefined ? {} : { approval }),
        ...keyOf(ctx),
      },
    );
  }

  /**
   * An integration changes or cancels its own AI draft (M7-T03b2). Never staff powers:
   * another creator's order is "not found" (checked before the revision, so nothing about
   * it leaks), a sent order is refused, and only line, note and cancel events pass.
   */
  async integrationChange(
    orderId: string,
    expectedRevision: number,
    actor: OrderActor,
    build: (current: OrderSnapshot) => OrderEventBody[],
    ctx: OrderCommandContext = {},
    /**
     * `evenIfTouched`: the creator takes its own draft back although a person changed it
     * (the online intake's last deadline, M8-T02). Still only a draft, still only at the
     * revision it read: a person sending it at that moment wins.
     */
    opts: { evenIfTouched?: boolean } = {},
  ): Promise<OrderSnapshot> {
    const found = await this.get(orderId);
    if (found?.createdBy.deviceId !== actor.deviceId) throw ApiError.notFound('Order');
    return this.once(orderId, ctx, () =>
      this.integrationChangeNow(orderId, expectedRevision, actor, build, ctx, opts),
    );
  }

  private async integrationChangeNow(
    orderId: string,
    expectedRevision: number,
    actor: OrderActor,
    build: (current: OrderSnapshot) => OrderEventBody[],
    ctx: OrderCommandContext,
    opts: { evenIfTouched?: boolean },
  ): Promise<OrderSnapshot> {
    // Status on the same read as the revision: a submit in between is caught here, and
    // the store's optimistic check refuses anything that lands after this read.
    const current = await this.current(orderId, expectedRevision);
    if (current.fulfillmentStatus === 'CANCELLED')
      throw ApiError.conflict('AI_ORDER_CANCELLED', 'This order was cancelled');
    if (current.fulfillmentStatus !== 'DRAFT')
      throw ApiError.conflict(
        'AI_ORDER_SENT',
        'Staff already have this order; the caller must ask the shop to change it',
      );
    // Once a person has touched the draft, what they checked is not overwritten.
    const history = opts.evenIfTouched === true ? [] : await this.deps.store.events(orderId);
    if (history.some((e) => e.deviceId !== actor.deviceId))
      throw ApiError.conflict(
        'AI_ORDER_IN_REVIEW',
        'Staff are checking this order; the caller must ask the shop to change it',
      );
    const events = build(current);
    if (events.some((e) => !INTEGRATION_EVENTS.has(e.type)))
      throw new Error('integration tried an event it may not use');
    if (events.length === 0) return current;
    return this.apply(current, events, actor, {
      expectedRevision,
      occurredAt: undefined,
      ...keyOf(ctx),
    });
  }

  fulfillment(
    orderId: string,
    request: FulfillmentActionRequest,
    principal: StaffPrincipal,
    ctx: OrderCommandContext = {},
  ): Promise<OrderSnapshot> {
    return this.once(orderId, ctx, () => this.fulfillmentNow(orderId, request, principal, ctx));
  }

  /**
   * Q-91: the kitchen recalled a bumped ticket of an order that was Ready: it is being made
   * again. The same permission as marking it Ready; the lifecycle refuses any other status.
   */
  async kitchenRecalled(
    orderId: string,
    expectedRevision: number,
    principal: StaffPrincipal,
  ): Promise<OrderSnapshot> {
    const current = await this.current(orderId, expectedRevision);
    this.need(principal, ACTION_PERMISSION.READY, undefined);
    return this.apply(current, [{ type: 'OrderKitchenRecalled' }], actorOf(principal), {
      expectedRevision,
      occurredAt: undefined,
    });
  }

  private async fulfillmentNow(
    orderId: string,
    request: FulfillmentActionRequest,
    principal: StaffPrincipal,
    ctx: OrderCommandContext,
  ): Promise<OrderSnapshot> {
    const current = await this.current(orderId, request.expectedRevision);
    this.need(principal, ACTION_PERMISSION[request.action], undefined);
    // Q-83: an unpaid delivery sent out by hand has no stop on any driver's phone, so its
    // cash could never be recorded. It goes on a run, or is paid first. $0 owes nothing.
    if (
      request.action === 'OUT_FOR_DELIVERY' &&
      ['UNPAID', 'PARTIALLY_PAID'].includes(current.paymentStatus) &&
      !(current.quote.ok && current.quote.totalCents === 0)
    )
      throw ApiError.conflict(
        'DELIVERY_UNPAID_NEEDS_RUN',
        "This order is not paid. Send it out on a driver's run so the driver can record the cash, or take payment first.",
      );
    return this.apply(current, [ACTION_EVENT[request.action]], actorOf(principal), {
      expectedRevision: request.expectedRevision,
      occurredAt: request.occurredAt,
      ...keyOf(ctx),
    });
  }

  async get(orderId: string): Promise<OrderSnapshot | undefined> {
    const snapshot = await this.deps.store.get(orderId);
    return snapshot?.locationId === this.deps.locationId ? snapshot : undefined;
  }

  /** The order's events, oldest first (who did what); none for another location's order. */
  async events(orderId: string): Promise<OrderEvent[]> {
    return (await this.get(orderId)) === undefined ? [] : this.deps.store.events(orderId);
  }

  list(options: ListOrdersOptions): Promise<OrderSummary[]> {
    return this.deps.store.list(this.deps.locationId, options);
  }

  /** The outbox job ID is the stable command key; obsolete revisions are acknowledged without firing. */
  reconcileSchedules(): Promise<number> {
    return this.deps.store.reconcileScheduled(this.deps.locationId);
  }

  openKitchenDay(actor: OrderActor): Promise<void> {
    return this.deps.store.openKitchenDay(this.deps.locationId, actor);
  }

  releaseAdvanceNotice(orderId: string): Promise<void> {
    return this.deps.store.releaseAdvanceNotice(this.deps.locationId, orderId);
  }

  /** The morning paper; an order taken ahead takes its number first (Q-79). */
  releaseScheduledPaper(orderId: string): Promise<void> {
    return this.deps.store.releaseScheduledPaper(
      this.deps.locationId,
      orderId,
      this.deps.numbering === 'CONTINUOUS' ? { counterKey: CONTINUOUS_KEY } : {},
    );
  }

  async fireScheduled(command: ScheduledFireCommand, key: string): Promise<void> {
    const current = await this.deps.store.get(command.orderId);
    if (current?.locationId !== this.deps.locationId) return;
    if (
      current.revision !== command.expectedRevision ||
      current.fulfillmentStatus !== 'ACCEPTED' ||
      current.fulfillment.scheduledAt !== command.scheduledAt
    )
      return;
    try {
      await this.apply(
        current,
        [{ type: 'OrderFired', scheduledFireKey: key }],
        { deviceId: 'hub-scheduler', employeeId: null },
        { expectedRevision: command.expectedRevision, occurredAt: undefined },
      );
    } catch (error) {
      // Another worker, manual fire, edit or cancel won the optimistic write.
      if (error instanceof ApiError && error.code === 'ORDER_REVISION_CONFLICT') return;
      throw error;
    }
  }

  // ---- internals -----------------------------------------------------------------

  /**
   * Run an order command once per request (R-10). A twin of this request that won between
   * the check and the write (two copies racing after a lapsed claim) also counts as done.
   */
  private async once(
    orderId: string,
    ctx: OrderCommandContext,
    run: () => Promise<OrderSnapshot>,
  ): Promise<OrderSnapshot> {
    const done = await this.replayed(orderId, ctx);
    if (done !== undefined) return done;
    try {
      return await run();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'ORDER_REVISION_CONFLICT') {
        const twin = await this.replayed(orderId, ctx);
        if (twin !== undefined) return twin;
      }
      throw error;
    }
  }

  /**
   * Risk R-10: the hub saved this request's change but died before recording its answer,
   * so the terminal replays it after the dead hub's claim lapsed. The change is done: answer
   * with the order as it is now, never a stale-revision refusal (which strands the order).
   */
  private async replayed(
    orderId: string,
    ctx: OrderCommandContext,
  ): Promise<OrderSnapshot | undefined> {
    if (ctx.requestKey === undefined) return undefined;
    if (!(await this.deps.store.appliedRequest(orderId, ctx.requestKey))) return undefined;
    return this.get(orderId);
  }

  private async current(orderId: string, expectedRevision: number): Promise<OrderSnapshot> {
    const current = await this.get(orderId);
    if (current === undefined) throw ApiError.notFound('Order');
    if (current.revision !== expectedRevision) {
      throw conflict(orderId, expectedRevision, current.revision);
    }
    return current;
  }

  private async apply(
    current: OrderSnapshot,
    events: readonly OrderEventBody[],
    actor: OrderActor,
    opts: {
      expectedRevision: number;
      occurredAt: string | undefined;
      submitted?: boolean;
      repeated?: { menuVersionId: string; quote: OrderSnapshot['quote'] };
      /** A manager approval spent inside the write (M6-T10d). */
      approval?: OrderApproval;
      /** The request's key, kept with the revision so its replay finds it (R-10). */
      requestKey?: string;
    },
  ): Promise<OrderSnapshot> {
    let state = fold(() => applyOrderEvents(stateOf(current), events));
    const now = this.deps.clock.now();
    const submitting = events.some((e) => e.type === 'OrderSubmitted');
    // A new type or time needs a new promise, before the kitchen has it and after (A2-02).
    const retiming =
      (current.fulfillmentStatus === 'ACCEPTED' ||
        SENT_STATUSES.includes(current.fulfillmentStatus)) &&
      (state.fulfillment.type !== current.fulfillment.type ||
        !sameTime(state.fulfillment.scheduledAt, current.fulfillment.scheduledAt));
    // An order for later whose time is cleared is now an order for now: it goes to the
    // kitchen in this same write, as the terminal fires an order sent without a time. Its
    // scheduled send belonged to the old revision and is skipped (A2-02).
    const sendsNow =
      current.fulfillmentStatus === 'ACCEPTED' &&
      state.fulfillmentStatus === 'ACCEPTED' &&
      current.fulfillment.scheduledAt !== undefined &&
      state.fulfillment.scheduledAt === undefined;
    // Food added or changed on a submitted order is judged against what is in stock now
    // (A1-04); a draft is judged in full at Send.
    const touched = changedLines(current.cart, state.cart);
    if (submitting) await this.refuseNewlyUnavailable(state.cart, current.menuVersionId);
    else if (current.fulfillmentStatus !== 'DRAFT' && touched.length > 0)
      await this.refuseNewlyUnavailable(
        { ...state.cart, lines: touched },
        current.menuVersionId,
        'edit',
      );
    // The website tells the customer what they chose (pay at pickup, or pay the driver). An
    // order that came from it keeps that choice: changing it would have the kitchen make one
    // thing while the customer waits for the other.
    if (
      current.channel === 'WEB' &&
      current.createdBy.deviceId === WEB_ORDER_DEVICE &&
      state.fulfillment.type !== current.fulfillment.type
    )
      throw ApiError.unprocessable(
        'WEB_ORDER_TYPE_FIXED',
        'The customer chose this on the website. To change pickup or delivery, cancel this order (the website tells them to call) and take it by phone.',
      );
    // Risk R-05: a time that has already passed is a typo or a stale screen, never an order.
    const scheduledAt = state.fulfillment.scheduledAt;
    if (
      // Only a time being set: changing just the order type must not trip over it.
      (submitting || scheduledAt !== current.fulfillment.scheduledAt) &&
      scheduledAt !== undefined &&
      Date.parse(scheduledAt) < now.getTime() - SCHEDULE_GRACE_MS
    )
      throw ApiError.unprocessable(
        'SCHEDULE_IN_PAST',
        'The scheduled time has already passed: choose a later time, or send it now without one',
      );
    // After the refusals above, which say what to fix in the order itself (Q-67).
    if (submitting) await this.refuseWithoutCustomer(current.channel, state);
    if (submitting || retiming) {
      const promise = estimatePromise({
        now,
        fulfillment: state.fulfillment,
        openOrders: await this.deps.store.activeKitchenOrderCount(this.deps.locationId, current.id),
        policy: this.deps.promisePolicy,
        timeZone: this.deps.location.timeZone,
      });
      events = submitting
        ? events.map((e) => (e.type === 'OrderSubmitted' ? { ...e, promise } : e))
        : [...events, { type: 'PromiseEstimated', promise }];
      state = fold(() => applyOrderEvents(stateOf(current), events));
    }
    if (sendsNow) {
      const fired: OrderEventBody = { type: 'OrderFired' };
      events = [...events, fired];
      state = fold(() => applyOrderEvents(state, [fired]));
    }
    // Re-price when the cart changed or at the moment of sale; later steps keep the quoted total.
    const reprice = events.some((e) => CART_EVENT_TYPES.has(e.type) || e.type === 'OrderSubmitted');
    let quote = opts.repeated?.quote ?? current.quote;
    let pricedAt = opts.repeated ? now.toISOString() : current.pricedAt;
    let customerGuard: { id: string; version: number } | undefined;
    if (reprice) {
      const at = this.pricedAt(current, now);
      let menu = await this.menuFor(opts.repeated?.menuVersionId ?? current.menuVersionId);
      // A repeat was previewed and priced at the latest menu; it is confirmed exactly as seen.
      if (!opts.repeated) {
        const untouched = new Set(touched.map((l) => l.lineId));
        menu = await this.withLatestAvailability(
          menu,
          state.cart.lines.filter((l) => !untouched.has(l.lineId)),
        );
        menu = this.forSchedule(menu, state);
      }
      const firstOrder = await this.firstOrder(state, menu, current);
      if (state.fulfillment.type === 'DELIVERY') {
        const resolved = await this.resolveDelivery(
          state,
          menu,
          current.id,
          current.revision,
          current.createdAt,
          at,
          firstOrder,
        );
        // A delivery draft may wait for its address, but a coupon the change made impossible
        // is refused at once, as for pickup (wave 20): never saved into the order's quote.
        // Without an address the delivery path makes no quote, so that check waits for one.
        const discountRefused =
          !resolved.quote.ok &&
          resolved.quote.errors.some((e) => e.code.startsWith('COUPON_')) &&
          events.some((e) => FOOD_OR_DISCOUNT_EVENTS.has(e.type));
        if (!resolved.quote.ok && (state.fulfillmentStatus !== 'DRAFT' || discountRefused))
          throw ApiError.unprocessable(
            'ORDER_NOT_PRICEABLE',
            state.fulfillmentStatus === 'DRAFT'
              ? 'The order cannot be priced as it stands; fix the listed problems and retry'
              : 'Delivery cannot be accepted; fix the listed problems',
            { details: { errors: resolved.quote.errors } },
          );
        if (opts.repeated && canonicalJson(resolved.quote) !== canonicalJson(opts.repeated.quote))
          throw ApiError.conflict(
            'REPEAT_PREVIEW_CHANGED',
            'Delivery changed; review a fresh repeat preview',
          );
        const event: OrderEventBody = { type: 'DeliveryZoneResolved', delivery: resolved.delivery };
        events = [...events, event];
        state = fold(() => applyOrderEvents(state, [event]));
        quote = resolved.quote;
        customerGuard = state.customer
          ? { id: state.customer.customerId, version: state.customer.customerVersion }
          : undefined;
      } else {
        if (state.delivery || state.fulfillment.deliveryZoneId) {
          const event: OrderEventBody = { type: 'DeliveryZoneResolved', delivery: null };
          events = [...events, event];
          state = fold(() => applyOrderEvents(state, [event]));
        }
        quote =
          opts.repeated?.quote ??
          this.priceState(state, menu, now, firstOrder, current.createdAt, at);
      }
      pricedAt = now.toISOString();
    }
    // Q-79: the number and business day are the day the order is made on. Sent for a later
    // day it has neither until its day's first release (this kitchen send, or the morning
    // paper). A numbered order keeps both, even when moved to a later day: the database never
    // lets an assigned business date change.
    const numbering = numberingDecision(
      {
        fulfillmentStatus: state.fulfillmentStatus,
        displayNumber: current.displayNumber,
        scheduledAt: state.fulfillment.scheduledAt,
      },
      now,
      { timeZone: this.deps.location.timeZone, cutoff: this.deps.location.businessDayCutoff },
    );
    // Q-78: nothing for the kitchen to make (salads, sides, drinks only): ready for the
    // counter as soon as it is sent, never waiting on a bump that cannot come.
    const menuVersionId = opts.repeated?.menuVersionId ?? current.menuVersionId;
    if (
      state.fulfillmentStatus === 'IN_PRODUCTION' &&
      events.some((e) => e.type === 'OrderFired') &&
      quote.ok &&
      !(await this.deps.store.hasKitchenFood(current.locationId, menuVersionId, quote))
    ) {
      const ready: OrderEventBody = { type: 'OrderReady' };
      events = [...events, ready];
      state = fold(() => applyOrderEvents(state, [ready]));
    }
    const snapshot: OrderSnapshot = {
      ...current,
      ...(state.delivery !== undefined ? { delivery: state.delivery } : {}),
      menuVersionId: opts.repeated?.menuVersionId ?? current.menuVersionId,
      ...(state.customer !== undefined ? { customer: state.customer } : {}),
      ...(state.promise ? { promise: state.promise } : {}),
      revision: current.revision + 1,
      fulfillment: state.fulfillment,
      fulfillmentStatus: state.fulfillmentStatus,
      paymentStatus: settledFree(state.paymentStatus, state.fulfillmentStatus, quote),
      cart: state.cart,
      quote,
      pricedAt,
      submittedAt: opts.submitted === true ? now.toISOString() : current.submittedAt,
      updatedAt: now.toISOString(),
    };
    try {
      return await this.deps.store.revise(
        current.id,
        opts.expectedRevision,
        {
          snapshot,
          events,
          ...(customerGuard ? { customerGuard } : {}),
          ...(opts.approval === undefined ? {} : { approval: opts.approval }),
          ...(opts.requestKey === undefined ? {} : { requestKey: opts.requestKey }),
          actor,
          occurredAt: opts.occurredAt === undefined ? now : new Date(opts.occurredAt),
        },
        numbering.kind === 'NUMBER' ? { allocateDisplayNumber: this.numberingAt(now) } : {},
      );
    } catch (error) {
      if (error instanceof OrderApprovalSpentError)
        throw new ApiError(403, 'APPROVAL_NOT_VALID', error.message, {
          details: { overrideId: error.overrideId },
        });
      if (error instanceof OrderCustomerConflictError) throw customerChanged();
      if (error instanceof OrderPaymentConflictError)
        throw ApiError.conflict('ORDER_PAYMENT_ADJUSTMENT_REQUIRED', error.message);
      if (error instanceof OrderDispatchConflictError)
        throw ApiError.conflict(
          'ORDER_ASSIGNED_TO_RUN',
          'Use the assigned delivery run to change fulfillment',
        );
      if (error instanceof OrderRevisionConflictError) {
        throw conflict(current.id, error.expectedRevision, error.actualRevision);
      }
      if (error instanceof ProductionRoutingError)
        throw ApiError.conflict(
          'KITCHEN_ROUTING_INCOMPLETE',
          'Kitchen routing needs attention before this order can be sent',
          { details: { reason: error.message } },
        );
      if (error instanceof OrderNotFoundError) throw ApiError.notFound('Order');
      throw error;
    }
  }

  private async resolveDelivery(
    state: OrderState,
    menu: PublishedMenu,
    id: string,
    revision: number,
    /** When the order was started: the combo window is judged then (see priceState). */
    startedAt: string,
    /** The moment its prices and the shop's hours are judged at; absent, now (see pricedAt). */
    pricedAt?: Date,
    /** The hub's answer to "first order here" (see firstOrder); absent, no. */
    isFirstOrder = false,
  ): Promise<{ delivery: DeliveryResolution; quote: QuoteResult }> {
    const checkCustomer = async () => {
      if (!state.customer) return;
      const profile = await this.deps.customers?.get(
        this.deps.locationId,
        state.customer.customerId,
      );
      if (profile?.version !== state.customer.customerVersion) throw customerChanged();
    };
    try {
      await checkCustomer();
      const result = await prepareDeliveryPreview({
        order: {
          id,
          revision,
          locationId: this.deps.locationId,
          channel: state.channel,
          cart: state.cart,
          ...(state.customer !== undefined ? { customer: state.customer } : {}),
        },
        menu,
        clock: this.deps.clock,
        timeZone: this.deps.location.timeZone,
        comboWindowAt: this.comboWindowAt(state, startedAt, this.deps.clock.now()),
        ...(pricedAt === undefined ? {} : { pricedAt: pricedAt.toISOString() }),
        isFirstOrder,
        locate:
          this.deps.locateDelivery ??
          (() => Promise.resolve({ status: 'UNRESOLVED', reason: 'NOT_CONFIGURED' })),
        // Note 9: a staff confirmation on the map, kept with the order's delivery evidence.
        staffConfirmation: state.delivery?.staffConfirmation,
      });
      await checkCustomer();
      const { orderId: _id, orderRevision: _revision, quote, ...evidence } = result;
      const delivery: DeliveryResolution = {
        ...evidence,
        notices: result.notices.filter((notice) => !notice.startsWith('Delivery preview only.')),
        ...(state.customer
          ? {
              customerId: state.customer.customerId,
              customerVersion: state.customer.customerVersion,
            }
          : {}),
        ...(state.customer?.address ? { addressId: state.customer.address.id } : {}),
        // Note 9: kept only while the hub still prices on it (same address, still unchecked).
        ...(result.eligibility.status === 'MATCH' &&
        result.eligibility.confirmedByStaff === true &&
        state.delivery?.staffConfirmation
          ? { staffConfirmation: state.delivery.staffConfirmation }
          : {}),
      };
      if (quote) return { delivery, quote };
      const eligibility = result.eligibility;
      const messages = {
        CUSTOMER_REQUIRED: 'Select a customer and delivery address.',
        ADDRESS_REQUIRED: 'Select a saved delivery address.',
        NO_DELIVERY:
          'This customer is marked no delivery. Choose pickup or ask a manager to review the customer profile.',
        ZONE_CONFIGURATION: 'Delivery areas need configuration. Ask a manager or choose pickup.',
        ADDRESS_UNRESOLVED: 'The saved address could not be matched to a delivery area.',
        IMPRECISE_LOCATION: 'The address location is not precise enough to confirm delivery.',
        LOCATION_UNRESOLVED:
          'Address lookup is unavailable or unresolved. Choose pickup or try again.',
        INVALID_LOCATION: 'The saved address location needs to be checked again.',
      } as const;
      return {
        delivery,
        quote: {
          ok: false,
          errors: [
            {
              code: eligibility.status === 'OUTSIDE' ? 'OUT_OF_ZONE' : 'DELIVERY_UNRESOLVED',
              message:
                eligibility.status === 'OUTSIDE'
                  ? 'The saved address is outside the delivery area.'
                  : eligibility.status === 'AMBIGUOUS'
                    ? 'The address matches overlapping delivery areas. Ask a manager to fix the area configuration.'
                    : eligibility.status === 'BLOCKED'
                      ? messages[eligibility.reason]
                      : 'Delivery could not be priced.',
              suggestions: [],
            },
          ],
        },
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(
        503,
        'DELIVERY_UNAVAILABLE',
        'Delivery lookup is temporarily unavailable',
        { retryable: true },
      );
    }
  }

  /**
   * The order's real business date, and the counter its number comes from: that date,
   * or one counter forever under continuous numbering (Q-15). Reports and the journal
   * read the business date, so it is never the counter's sentinel.
   */
  private numberingAt(now: Date): { businessDate: string; counterKey?: string } {
    const { timeZone, businessDayCutoff } = this.deps.location;
    const date = businessDate(now, timeZone, businessDayCutoff);
    return this.deps.numbering === 'CONTINUOUS'
      ? { businessDate: date, counterKey: CONTINUOUS_KEY }
      : { businessDate: date };
  }

  /**
   * The principal has the permission (nothing to spend), or names a manager approval for
   * exactly this change, which the order write spends inside its transaction (M6-T10d):
   * only from the session that asked, only for the change it was approved for, and a
   * write that fails keeps it. Without one, the refusal carries the challenge the
   * approval must name.
   */
  private need(
    principal: StaffPrincipal,
    permission: Permission,
    overrideId: string | undefined,
    change?: unknown,
  ): OrderApproval | undefined {
    if (principal.permissions.includes(permission)) return undefined;
    const challenge =
      change === undefined
        ? undefined
        : createHash('sha256').update(canonicalJson({ permission, change })).digest('hex');
    if (overrideId !== undefined && challenge !== undefined)
      return { overrideId, permission, sessionId: principal.sessionId, challenge };
    // No approval can be named for this step (no PIN sheet): say who may do it instead.
    const message =
      challenge === undefined
        ? 'You are not allowed to do this step. Ask a manager to sign in.'
        : 'A manager needs to approve this';
    throw new ApiError(403, 'PERMISSION_DENIED', message, {
      details: {
        permission,
        overridable: challenge !== undefined,
        ...(challenge === undefined ? {} : { challenge }),
      },
    });
  }

  /**
   * Risk R-03: the order keeps the prices it started with, but an item or option 86'd (or
   * removed) on the menu published since then is refused at Send, by name. Removing a
   * topping never counts. Q-80 / R-18: so is a size 86'd since, and a topping the pizza has
   * without asking (recipe, group default) that went out since: the order was priced with
   * it on, so staff take it off by hand rather than the ticket changing silently.
   */
  private async refuseNewlyUnavailable(
    cart: Cart,
    menuVersionId: string,
    /** `edit`: food added to or changed on an order already submitted (A1-04). */
    when: 'send' | 'edit' = 'send',
  ): Promise<void> {
    const latest = await this.deps.menuSource.latest(this.deps.locationId);
    if (latest === undefined || latest.id === menuVersionId) return;
    // Names come from the menu the order started on when the new one no longer has them.
    const pinned = await this.deps.menuSource.byId(menuVersionId);
    const nameOf = (id: string) =>
      pinned?.document.items.find((i) => i.id === id)?.name ??
      pinned?.document.modifiers.find((m) => m.id === id)?.name ??
      id;
    const items = new Map(latest.document.items.map((i) => [i.id, i]));
    const modifiers = new Map(latest.document.modifiers.map((m) => [m.id, m]));
    const pinnedItems = new Map((pinned?.document.items ?? []).map((i) => [i.id, i]));
    const pinnedModifiers = new Map((pinned?.document.modifiers ?? []).map((m) => [m.id, m]));
    const groups = new Map((pinned?.document.modifierGroups ?? []).map((g) => [g.id, g]));
    const out = new Set<string>();
    for (const line of cart.lines) {
      const parts = line.sections?.parts ?? [];
      const outItems = new Set<string>();
      for (const id of [line.itemId, ...parts.map((p) => p.itemId)]) {
        const item = items.get(id);
        if (item === undefined || !item.active || !item.available) {
          out.add(item?.name ?? nameOf(id));
          outItems.add(id);
        }
      }
      // The size (absent flag = in stock), on the line's item and on each section's pizza.
      const sizeKey = (items.get(line.itemId) ?? pinnedItems.get(line.itemId))?.variants.find(
        (v) => v.id === line.variantId,
      )?.sizeKey;
      for (const id of [line.itemId, ...parts.map((p) => p.itemId)]) {
        if (outItems.has(id)) continue;
        const item = items.get(id);
        const was = pinnedItems.get(id)?.variants.find((v) => v.sizeKey === sizeKey);
        const now = item?.variants.find((v) =>
          id === line.itemId ? v.id === line.variantId : v.sizeKey === sizeKey,
        );
        if (now === undefined || now.available === false)
          out.add(`${(now ?? was)?.name ?? line.variantId} ${item?.name ?? nameOf(id)}`.trim());
      }
      const picks = [...line.modifiers, ...parts.flatMap((p) => p.modifiers)];
      for (const sel of picks) {
        if (sel.action === 'REMOVE') continue;
        const modifier = modifiers.get(sel.modifierId);
        if (modifier === undefined || !modifier.active || !modifier.available)
          out.add(modifier?.name ?? nameOf(sel.modifierId));
      }
      // What the pizza has without asking: its recipe, and defaults of groups left alone
      // (conditional groups aside). Only what was in stock when the order started.
      const handled = new Set(
        picks.flatMap((s) =>
          s.action === 'REMOVE'
            ? [s.modifierId]
            : s.action === 'SUBSTITUTE' && s.replacesModifierId !== undefined
              ? [s.replacesModifierId]
              : [],
        ),
      );
      for (const id of [line.itemId, ...parts.map((p) => p.itemId)]) {
        const item = pinnedItems.get(id);
        if (item === undefined || outItems.has(id)) continue;
        const implicit = [...(item.recipe?.includedModifierIds ?? [])];
        for (const groupId of item.modifierGroupIds) {
          const group = groups.get(groupId);
          if (group === undefined || group.requiresModifierIds !== undefined) continue;
          if (picks.some((s) => s.action !== 'REMOVE' && group.modifierIds.includes(s.modifierId)))
            continue;
          implicit.push(...group.defaultModifierIds);
        }
        for (const modifierId of implicit) {
          if (handled.has(modifierId)) continue;
          const was = pinnedModifiers.get(modifierId);
          if (was === undefined || !was.active || !was.available) continue;
          const now = modifiers.get(modifierId);
          if (now === undefined || !now.active || !now.available)
            out.add(`${was.name} (on the ${item.name})`);
        }
      }
    }
    if (out.size === 0) return;
    const names = [...out];
    const verb = names.length === 1 ? 'is' : 'are';
    throw ApiError.unprocessable(
      'ITEM_UNAVAILABLE',
      when === 'edit'
        ? `${names.join(', ')} ${verb} not available right now (86'd): choose something else`
        : `${names.join(', ')} ${verb} no longer available (86'd since this order was started): remove ${names.length === 1 ? 'it' : 'them'} and send again`,
      { details: { unavailable: names } },
    );
  }

  private async menuFor(menuVersionId: string | undefined): Promise<PublishedMenu> {
    const { menuSource, locationId } = this.deps;
    const menu =
      menuVersionId === undefined
        ? await menuSource.latest(locationId)
        : await menuSource.byId(menuVersionId);
    if (menu?.document.locationId === locationId) return menu;
    if (menuVersionId !== undefined) throw ApiError.notFound(`Menu version ${menuVersionId}`);
    throw new ApiError(
      503,
      'MENU_NOT_PUBLISHED',
      'No menu has been published for this location yet',
      {
        retryable: true,
      },
    );
  }

  /**
   * What a cart costs today as a pickup on a channel, without creating anything: for an
   * integration to check a price before it drafts an order that cannot be priced yet (a web
   * delivery waits for its address). Not ok: the cart cannot be made as it is.
   */
  async pickupPrice(cart: Cart, channel: OrderSnapshot['channel']): Promise<QuoteResult> {
    const menu = await this.menuFor(undefined);
    return price(
      cart,
      menu.document,
      PricingContextSchema.parse({
        locationId: this.deps.locationId,
        at: this.deps.clock.now().toISOString(),
        channel,
        fulfillmentType: 'PICKUP',
        timeZone: this.deps.location.timeZone,
        isFirstOrder: false,
      }),
    );
  }

  /**
   * When an order's combos are judged (wave 21, `comboWindowAt` in @cassidys/domain): an
   * order for later at its scheduled time, else its start time while still the same business
   * date, else now. Every repricing path uses this one rule.
   */
  comboWindowAt(
    state: Pick<OrderState, 'fulfillment'>,
    startedAt: string | undefined,
    now: Date,
  ): string {
    return comboWindowAt({
      now,
      startedAt,
      scheduledAt: state.fulfillment.scheduledAt,
      timeZone: this.deps.location.timeZone,
      cutoff: this.deps.location.businessDayCutoff,
    });
  }

  /**
   * The moment an existing order's prices, coupons and the shop's hours are judged at (audit
   * 2026-11-19, A2-01). An order the shop has taken is one sale made at one time: a note, a
   * voided line or an added side later must not end a timed price for food already sold, and
   * must still be possible after closing while the kitchen is making it. So a sent order is
   * always priced as at its sale. A web or phone-agent order waits for a person to send it;
   * the customer placed it when it arrived, so that is its moment for good, before the tap
   * and after it: one placed at 9:49 is not refused because the tap came at 9:52, after the
   * last-order time, and a note added at 9:55 is not refused either (the tap's own time is
   * past the limit too). A counter order not yet sent is priced now.
   */
  private pricedAt(
    current: Pick<OrderSnapshot, 'submittedAt' | 'createdAt' | 'channel'>,
    now: Date,
  ): Date {
    if (current.channel === 'WEB' || current.channel === 'AI_PHONE')
      return new Date(current.createdAt);
    if (current.submittedAt !== null) return new Date(current.submittedAt);
    return now;
  }

  /**
   * The order's pinned menu with today's stock (A1-04): prices stay those the order started
   * with, but what is 86'd, or back, is read from the latest published menu. An item or
   * option the latest menu no longer has counts as out. Food already on the order and not
   * touched by this change is never made unpriceable by it (Send names it separately).
   */
  private async withLatestAvailability(
    pinned: PublishedMenu,
    untouched: Cart['lines'],
  ): Promise<PublishedMenu> {
    const latest = await this.deps.menuSource.latest(this.deps.locationId);
    if (latest === undefined || latest.id === pinned.id) return pinned;
    const keptItems = new Set<string>();
    const keptModifiers = new Set<string>();
    // Q-80: sizes (`itemId/sizeKey`), and the toppings a pizza has without asking (recipe,
    // group defaults), so an untouched line is never left without one it was priced with.
    const keptSizes = new Set<string>();
    const pinnedItems = new Map(pinned.document.items.map((i) => [i.id, i]));
    const pinnedGroups = new Map(pinned.document.modifierGroups.map((g) => [g.id, g]));
    for (const line of untouched) {
      const parts = line.sections?.parts ?? [];
      const sizeKey = pinnedItems
        .get(line.itemId)
        ?.variants.find((v) => v.id === line.variantId)?.sizeKey;
      for (const id of [line.itemId, ...parts.map((p) => p.itemId)]) {
        keptItems.add(id);
        if (sizeKey !== undefined) keptSizes.add(`${id}/${sizeKey}`);
        const item = pinnedItems.get(id);
        for (const m of item?.recipe?.includedModifierIds ?? []) keptModifiers.add(m);
        for (const g of item?.modifierGroupIds ?? [])
          for (const m of pinnedGroups.get(g)?.defaultModifierIds ?? []) keptModifiers.add(m);
      }
      for (const sel of [...line.modifiers, ...parts.flatMap((p) => p.modifiers)])
        keptModifiers.add(sel.modifierId);
    }
    const stock = <T extends { id: string; active: boolean; available: boolean }>(
      entry: T,
      now: { active: boolean; available: boolean } | undefined,
      kept: boolean,
    ): T => {
      const active = now?.active ?? false;
      const available = now?.available ?? false;
      return kept
        ? { ...entry, active: entry.active || active, available: entry.available || available }
        : { ...entry, active, available };
    };
    const items = new Map(latest.document.items.map((i) => [i.id, i]));
    const modifiers = new Map(latest.document.modifiers.map((m) => [m.id, m]));
    // A size's flag: absent = in stock; a size the latest item no longer has counts as out.
    type Variant = PublishedMenu['document']['items'][number]['variants'][number];
    const size = (itemId: string, v: Variant): Variant => {
      const now = items.get(itemId)?.variants.find((x) => x.id === v.id);
      const inStock =
        (now !== undefined && now.available !== false) ||
        (keptSizes.has(`${itemId}/${v.sizeKey}`) && v.available !== false);
      if (!inStock) return { ...v, available: false };
      const { available: _flag, ...rest } = v;
      return rest;
    };
    return {
      ...pinned,
      document: {
        ...pinned.document,
        items: pinned.document.items.map((i) => ({
          ...stock(i, items.get(i.id), keptItems.has(i.id)),
          variants: i.variants.map((v) => size(i.id, v)),
        })),
        modifiers: pinned.document.modifiers.map((m) =>
          stock(m, modifiers.get(m.id), keptModifiers.has(m.id)),
        ),
      },
    };
  }

  /**
   * An order for later is judged by the shop's hours at its scheduled time, not at the
   * moment it arrives (A6-04), as the website service does (`quoteFor`): a web order placed
   * at 11 PM for lunch tomorrow is taken. The engine has no option to judge hours at another
   * time, so after checking them here it prices without its "open now" and last-order
   * checks. Staff orders are never refused by the hours, now or at the scheduled time (the
   * engine's rule since Q-27, 2026-11-23; the order screen warns). No hours on the menu
   * means no limit.
   */
  private forSchedule(menu: PublishedMenu, state: OrderState): PublishedMenu {
    const scheduledAt = state.fulfillment.scheduledAt;
    if (scheduledAt === undefined) return menu;
    const doc = menu.document;
    const local = localParts(scheduledAt, this.deps.location.timeZone);
    const online = refusesWhenClosed(state.channel);
    const closed = (message: string) =>
      ApiError.unprocessable(
        'ORDER_NOT_PRICEABLE',
        'The order cannot be priced as it stands; fix the listed problems and retry',
        {
          details: {
            errors: [
              { code: 'STORE_CLOSED', message, path: 'fulfillment.scheduledAt', suggestions: [] },
            ],
          },
        },
      );
    if (!isStoreOpen(doc.hours, local)) {
      if (!online) return menu;
      throw closed('The shop is closed at the scheduled time. Choose another time.');
    }
    if (online) {
      const passed = pastLastOrder(doc.lastOrder, local, state.fulfillment.type);
      if (passed !== undefined)
        throw closed(`${lastOrderMessage(passed)}. Choose an earlier time.`);
    }
    return { ...menu, document: { ...doc, hours: {}, lastOrder: {} } };
  }

  /**
   * The hub's answer to "is this the customer's first order here" (A1-08): never the
   * request's. No customer, or a menu with no first-order offer, is no without asking.
   */
  private async firstOrder(
    state: OrderState,
    menu: PublishedMenu,
    order: { id: string; createdAt: string },
  ): Promise<boolean> {
    const check = this.deps.isFirstOrder;
    if (check === undefined || !state.customer) return false;
    if (!menu.document.coupons.some((c) => c.firstOrderOnly && c.active)) return false;
    try {
      return await check(state.customer.customerId, order);
    } catch {
      throw new ApiError(
        503,
        'CUSTOMERS_UNAVAILABLE',
        'Customer records are temporarily unavailable',
        { retryable: true },
      );
    }
  }

  private priceState(
    state: OrderState,
    menu: PublishedMenu,
    now: Date,
    isFirstOrder: boolean,
    /**
     * When the order was started (wave 21): a combo's days and hours are judged then, so a lunch
     * special rung up at 3:58 is still one when the order is sent at 4:01 or changed later.
     */
    startedAt: string,
    /** The moment prices, coupons and hours are judged at; a new order is priced now. */
    at: Date = now,
  ): OrderSnapshot['quote'] {
    const ctx = PricingContextSchema.parse({
      comboWindowAt: this.comboWindowAt(state, startedAt, now),
      ...(state.customer ? { customerId: state.customer.customerId } : {}),
      locationId: this.deps.locationId,
      at: at.toISOString(),
      channel: state.channel,
      fulfillmentType: state.fulfillment.type,
      timeZone: this.deps.location.timeZone,
      ...(state.fulfillment.deliveryZoneId === undefined
        ? {}
        : { deliveryZoneId: state.fulfillment.deliveryZoneId }),
      isFirstOrder,
    });
    const result = price(state.cart, menu.document, ctx);
    if (!result.ok) {
      if (state.fulfillmentStatus === 'DRAFT' && state.fulfillment.type === 'DELIVERY')
        return result;
      throw ApiError.unprocessable(
        'ORDER_NOT_PRICEABLE',
        'The order cannot be priced as it stands; fix the listed problems and retry',
        { details: { errors: result.errors } },
      );
    }
    return { ...result, menuVersionId: menu.id };
  }
}

function stateOf(s: OrderSnapshot): OrderState {
  return {
    ...(s.delivery !== undefined ? { delivery: s.delivery } : {}),
    ...(s.customer !== undefined ? { customer: s.customer } : {}),
    ...(s.promise ? { promise: s.promise } : {}),
    channel: s.channel,
    fulfillment: s.fulfillment,
    cart: s.cart,
    fulfillmentStatus: s.fulfillmentStatus,
    paymentStatus: s.paymentStatus,
  };
}

function customerChanged(): ApiError {
  return ApiError.conflict(
    'CUSTOMER_VERSION_CONFLICT',
    'Customer changed; select the current profile before checking delivery',
  );
}

/** True when a manual discount is above the menu's staff limit (Q-07; same rule as pricing). */
function overLimit(discount: Cart['manualDiscount'], menu: MenuDocument): boolean {
  if (discount === undefined) return false;
  const limit = menu.policies.managerDiscountThreshold;
  return discount.kind === 'PERCENT'
    ? discount.bps > limit.percentBps
    : discount.cents > limit.amountCents;
}

/**
 * True when a code names a percent coupon above the staff percent limit (Q-07; the pricing
 * engine flags the same adjustment `requiresManager`). Unknown codes are left to pricing.
 */
function couponOverLimit(code: string, menu: MenuDocument): boolean {
  const wanted = code.trim().toUpperCase();
  const coupon = menu.coupons.find((c) => c.code === wanted && !c.automatic);
  return (
    coupon?.type === 'PERCENT' &&
    (coupon.percentBps ?? 0) > menu.policies.managerDiscountThreshold.percentBps
  );
}

/** The same moment, or both absent (an ISO time may be written more than one way). */
function sameTime(a: string | undefined, b: string | undefined): boolean {
  return a === undefined || b === undefined ? a === b : Date.parse(a) === Date.parse(b);
}

/** Does a batch change where or when an order is fulfilled (type, table, time; not a note)? */
function movesOrder(from: Fulfillment, events: ReviseOrderRequest['events']): boolean {
  let at = from;
  for (const event of events) {
    if (event.type !== 'FulfillmentSet') continue;
    const next = event.fulfillment;
    if (
      next.type !== at.type ||
      next.tableNumber !== at.tableNumber ||
      !sameTime(next.scheduledAt, at.scheduledAt)
    )
      return true;
    at = next;
  }
  return false;
}

/** Lines that are new, or differ from the same line before the change. */
function changedLines(before: Cart, after: Cart): Cart['lines'] {
  const old = new Map(before.lines.map((l) => [l.lineId, canonicalJson(l)]));
  return after.lines.filter((l) => old.get(l.lineId) !== canonicalJson(l));
}

/** Changes to the food or the discount: the ones a coupon refusal is about. */
const FOOD_OR_DISCOUNT_EVENTS: ReadonlySet<OrderEventBody['type']> = new Set([
  'LineAdded',
  'LineChanged',
  'LineVoided',
  'AdjustmentApplied',
]);

/** What an integration may do to its own draft (no discounts, submit, fire or customers). */
const INTEGRATION_EVENTS: ReadonlySet<OrderEventBody['type']> = new Set([
  'LineAdded',
  'LineChanged',
  'LineVoided',
  'ComplimentaryChanged',
  'FulfillmentSet',
  'OrderCancelled',
]);

/**
 * Risk R-02: a sent order whose total is $0 (fully comped, with the manager approval the
 * discount needed) owes nothing, so it is settled as COMPED and can be completed. If an
 * edit later makes it owe money, it is UNPAID again. Drafts and cancelled orders, and
 * orders with any payment, keep their status.
 */
function settledFree(
  status: OrderSnapshot['paymentStatus'],
  fulfillment: OrderSnapshot['fulfillmentStatus'],
  quote: OrderSnapshot['quote'],
): OrderSnapshot['paymentStatus'] {
  const owesNothing = quote.ok && quote.totalCents === 0;
  const live = fulfillment !== 'DRAFT' && fulfillment !== 'CANCELLED';
  if (status === 'UNPAID' && live && owesNothing) return 'COMPED';
  if (status === 'COMPED' && !owesNothing) return 'UNPAID';
  return status;
}

/** What a cancel route supplies for the step right after the cancel is saved. */
export interface CancelHooks {
  /**
   * ADR-0019: called once the cancel is committed, with the cancelled order and who
   * cancelled it. Puts back what needs no person (payments by customer credit). The cancel
   * stands whatever it does, so it handles and reports its own failures.
   */
  afterCancel?: (cancelled: OrderSnapshot, principal: StaffPrincipal) => Promise<void>;
}

/** What the revise route supplies about the order's money (ADR-0019). */
export interface ReviseHooks {
  /** Whether a payment by customer credit stands on the order (not undone, not a reversal). */
  customerCreditStands?: (orderId: string) => Promise<boolean>;
}

/** What the cancel-after-sale route supplies: the hub's money/day refusal and an approver lookup. */
export interface CancelAfterSaleHooks extends CancelHooks {
  /** Throws an ApiError when the order's money or day forbids the cancel (Q-81). */
  refuse?: (current: OrderSnapshot) => Promise<void>;
  /** The manager who gave an unspent approval; undefined when there is none. */
  approverOf?: (overrideId: string) => Promise<string | undefined>;
}

/** Per-request facts the commands need beyond the body: the idempotency key (R-10). */
export interface OrderCommandContext {
  requestKey?: string;
}

function keyOf(ctx: OrderCommandContext): { requestKey?: string } {
  return ctx.requestKey === undefined ? {} : { requestKey: ctx.requestKey };
}

function actorOf(principal: StaffPrincipal): OrderActor {
  return { deviceId: principal.deviceId, employeeId: principal.employee.id };
}

function fold<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof OrderEventError) {
      if (LIFECYCLE_REFUSALS.has(error.code)) {
        throw ApiError.conflict(error.code, error.message, {
          details: { eventIndex: error.eventIndex ?? null },
        });
      }
      throw ApiError.unprocessable('ORDER_EVENT_INVALID', error.message, {
        details: { code: error.code, eventIndex: error.eventIndex ?? null },
        ...(error.eventIndex === undefined ? {} : { path: `events.${error.eventIndex}` }),
      });
    }
    throw error;
  }
}

function conflict(orderId: string, expectedRevision: number, actualRevision: number): ApiError {
  return ApiError.conflict(
    'ORDER_REVISION_CONFLICT',
    `Order ${orderId} changed on another terminal (you have revision ${expectedRevision}, current is ${actualRevision}); reload and reapply`,
    { details: { expectedRevision, actualRevision } },
  );
}

/** PostgreSQL unique_violation (SQLSTATE 23505), however the driver wrapped it. */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
  );
}
