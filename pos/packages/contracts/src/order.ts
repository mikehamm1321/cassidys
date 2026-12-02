import { z } from 'zod';
import { maskCardNumbers } from './card-numbers';
import { CartLineSchema, CartSchema, PricingContextSchema } from './cart';
import { MenuIdSchema } from './menu';
import { QuoteResultSchema, type QuoteOk } from './quote';
import { CustomerAddressSchema, CustomerFlagSchema, CustomerPhoneSchema } from './customer';
import { DeliveryResolutionSchema } from './delivery';
import { DeliveryUncheckedReasonSchema } from './delivery';
import { OrderTenderRefundedSchema } from './tender-refund';
import { OrderTenderCorrectedSchema } from './tender-correction';

/**
 * Orders (BLUEPRINT §8, ADR-0005). An order is an append-only stream of
 * events; the hub folds them into a snapshot, prices the cart with the one
 * pricing engine, and stores snapshot + totals per revision. Clients send
 * events with `expectedRevision`; a stale revision is a 409.
 */

const ChannelSchema = PricingContextSchema.shape.channel;
const FulfillmentTypeSchema = PricingContextSchema.shape.fulfillmentType;
const IsoDateTime = z.iso.datetime({ offset: true });

export const FulfillmentStatusSchema = z.enum([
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
]);
export type FulfillmentStatus = z.infer<typeof FulfillmentStatusSchema>;

export const PaymentStatusSchema = z.enum([
  'UNPAID',
  'PARTIALLY_PAID',
  'PAID',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'COMPED',
  'DISPUTED',
]);
export type PaymentStatus = z.infer<typeof PaymentStatusSchema>;

/** Who did it, from which device (§8.6). Employees arrive with M3-T02; null until then. */
export const OrderActorSchema = z.object({
  deviceId: z.string().min(1).max(64),
  employeeId: z.string().min(1).max(64).nullable().default(null),
});
export type OrderActor = z.infer<typeof OrderActorSchema>;

export const FulfillmentSchema = z.object({
  type: FulfillmentTypeSchema,
  /** Absent = as soon as possible. */
  scheduledAt: IsoDateTime.optional(),
  deliveryZoneId: MenuIdSchema.optional(),
  tableNumber: z.string().min(1).max(16).optional(),
  /** Order-level note for the kitchen or the counter ("call on arrival"). */
  note: z.string().max(500).transform(maskCardNumbers).optional(),
});
export type Fulfillment = z.infer<typeof FulfillmentSchema>;

/** Profile data explicitly selected for this order; private CRM notes are excluded. */
export const OrderCustomerSchema = z
  .object({
    customerId: z.uuid(),
    customerVersion: z.number().int().positive(),
    name: z.string().min(1).max(200),
    phone: CustomerPhoneSchema.optional(),
    address: CustomerAddressSchema.optional(),
    flags: z.array(CustomerFlagSchema),
  })
  .strict();
export type OrderCustomer = z.infer<typeof OrderCustomerSchema>;
export const CustomerSelectionSchema = z
  .object({
    customerId: z.uuid(),
    customerVersion: z.number().int().positive(),
    phoneId: z.uuid().optional(),
    addressId: z.uuid().optional(),
  })
  .strict()
  .nullable();
export type CustomerSelection = z.infer<typeof CustomerSelectionSchema>;
export const CustomerSelectedSchema = z
  .object({ type: z.literal('CustomerSelected'), selection: CustomerSelectionSchema })
  .strict();
/**
 * Q-94 (owner, 2026-11-23): with the hub away a customer can be neither looked up nor saved,
 * so the cashier types a name and a phone and carries on. The terminal sends this with the
 * order when the hub is back; the hub finds the customer on file (the phone belongs to one
 * customer and the name fits) or makes a new one, and stores the resolved `CustomerAssigned`.
 */
export const CustomerTypedSchema = z
  .object({
    type: z.literal('CustomerTyped'),
    name: z.string().trim().min(1).max(200),
    phone: z.string().trim().min(1).max(40),
  })
  .strict();
/** Internal only: the hub resolves and validates references before storing this event. */
export const CustomerAssignedSchema = z
  .object({ type: z.literal('CustomerAssigned'), customer: OrderCustomerSchema.nullable() })
  .strict();
export const DeliveryZoneResolvedSchema = z
  .object({
    type: z.literal('DeliveryZoneResolved'),
    delivery: DeliveryResolutionSchema.nullable(),
  })
  .strict();

/** A cart line inside an event always carries its id so later events can refer to it. */
export const OrderLineInputSchema = CartLineSchema.required({ lineId: true });
export type OrderLineInput = z.infer<typeof OrderLineInputSchema>;

const ManualDiscountSchema = CartSchema.shape.manualDiscount.unwrap();

// ---- Event bodies (what a client sends; the hub adds the envelope) ------------

export const OrderDraftedSchema = z.object({
  type: z.literal('OrderDrafted'),
  channel: ChannelSchema,
  fulfillment: FulfillmentSchema,
  cart: CartSchema,
});
export const LineAddedSchema = z.object({
  type: z.literal('LineAdded'),
  line: OrderLineInputSchema,
});
export const LineChangedSchema = z.object({
  type: z.literal('LineChanged'),
  lineId: z.string().min(1).max(64),
  line: OrderLineInputSchema,
});
export const LineVoidedSchema = z.object({
  type: z.literal('LineVoided'),
  lineId: z.string().min(1).max(64),
  reason: z.string().min(1).max(200),
});
export const AdjustmentAppliedSchema = z.object({
  type: z.literal('AdjustmentApplied'),
  adjustment: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('COUPON'), code: z.string().min(1).max(32) }),
    z.object({ kind: z.literal('MANUAL'), discount: ManualDiscountSchema }),
  ]),
});
export const AdjustmentRemovedSchema = z.object({
  type: z.literal('AdjustmentRemoved'),
  adjustment: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('COUPON'), code: z.string().min(1).max(32) }),
    z.object({ kind: z.literal('MANUAL') }),
  ]),
});
/** "No ranch": decline (or restore) a complimentary item the order earns (menu.complimentary). */
export const ComplimentaryChangedSchema = z.object({
  type: z.literal('ComplimentaryChanged'),
  ruleId: MenuIdSchema,
  declined: z.boolean(),
});
/**
 * Owner's note 9 (2026-11-25): the hub could not check the delivery address (`reason`, as the
 * cashier saw it); staff looked at the map and confirmed it is inside the delivery area. Who and
 * when are the event's envelope. Never coordinates: the picked suggestion's pin stays on the
 * terminal (ADR-0016). The hub accepts it only where it offered it (`confirmable`).
 */
export const DeliveryAreaConfirmedSchema = z
  .object({ type: z.literal('DeliveryAreaConfirmed'), reason: DeliveryUncheckedReasonSchema })
  .strict();
export const FulfillmentSetSchema = z.object({
  type: z.literal('FulfillmentSet'),
  fulfillment: FulfillmentSchema,
});
export const PromiseEstimateSchema = z.object({
  promisedAt: IsoDateTime,
  calculatedAt: IsoDateTime,
  timeZone: z.string().min(1),
  basis: z.enum(['SCHEDULED', 'BASE_PLUS_LOAD']),
  baseMinutes: z.number().int().min(0).max(360),
  loadMinutes: z.number().int().min(0).max(360),
  openOrders: z.number().int().nonnegative(),
});
export type PromiseEstimate = z.infer<typeof PromiseEstimateSchema>;
export const OrderSubmittedSchema = z.object({
  type: z.literal('OrderSubmitted'),
  promise: PromiseEstimateSchema.optional(),
});
export const PromiseEstimatedSchema = z.object({
  type: z.literal('PromiseEstimated'),
  promise: PromiseEstimateSchema,
});
export const OrderCancelledSchema = z.object({
  type: z.literal('OrderCancelled'),
  reason: z.string().min(1).max(200),
});
export const OrderFiredSchema = z.object({
  type: z.literal('OrderFired'),
  /** Durable internal outbox command ID for automatic scheduled firing. */
  scheduledFireKey: z.uuid().optional(),
});
export const ScheduledFireCommandSchema = z
  .object({
    orderId: z.uuid(),
    expectedRevision: z.number().int().positive(),
    scheduledAt: IsoDateTime,
    fireAt: IsoDateTime,
  })
  .strict();
export type ScheduledFireCommand = z.infer<typeof ScheduledFireCommandSchema>;
export const OrderReadySchema = z.object({ type: z.literal('OrderReady') });
/**
 * Q-91 (owner, 2026-11-23): a cook recalled a bumped ticket of an order that was Ready, so
 * the order is being made again. Written by the hub when the kitchen screen recalls; no
 * screen sends it.
 */
export const OrderKitchenRecalledSchema = z.object({ type: z.literal('OrderKitchenRecalled') });
export const OrderPickedUpSchema = z.object({ type: z.literal('OrderPickedUp') });
export const OrderServedSchema = z.object({ type: z.literal('OrderServed') });
export const OrderOutForDeliverySchema = z.object({ type: z.literal('OrderOutForDelivery') });
export const OrderDeliveredSchema = z.object({ type: z.literal('OrderDelivered') });
const DeliveryExceptionFields = { runId: z.uuid(), reason: z.string().trim().min(1).max(200) };
export const OrderDeliveryFailedSchema = z.object({
  type: z.literal('OrderDeliveryFailed'),
  ...DeliveryExceptionFields,
});
export const OrderDeliveryRetryAuthorizedSchema = z.object({
  type: z.literal('OrderDeliveryRetryAuthorized'),
  ...DeliveryExceptionFields,
});
export const OrderDeliveryCancelledSchema = z.object({
  type: z.literal('OrderDeliveryCancelled'),
  ...DeliveryExceptionFields,
});
export const OrderCompletedSchema = z.object({ type: z.literal('OrderCompleted') });
/** Statuses an order has once its food left the shop (or the sale is done): Q-81. */
export const AFTER_SALE_STATUSES = [
  'PICKED_UP',
  'SERVED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'COMPLETED',
] as const;
/**
 * Q-81 (owner, 2026-11-22): a manager re-opens and cancels an order that has left or is
 * completed. Its own event, so reports tell a void after the sale from a cancel before the
 * food was made, and the kitchen is not sent a "cancelled" ticket for finished food.
 */
export const OrderCancelledAfterSaleSchema = z.object({
  type: z.literal('OrderCancelledAfterSale'),
  reason: z.string().trim().min(1).max(200),
  /** The status the order was in when it was cancelled. */
  from: z.enum(AFTER_SALE_STATUSES),
  /** Who approved it: the manager's own session, or the manager whose PIN approved it. */
  approvedBy: z.string().min(1),
});

/** Fulfillment steps (§8.3); the hub's lifecycle table decides which are legal (M3-T03). */
export const OrderLifecycleEventSchema = z.discriminatedUnion('type', [
  OrderSubmittedSchema,
  OrderFiredSchema,
  OrderReadySchema,
  OrderKitchenRecalledSchema,
  OrderPickedUpSchema,
  OrderServedSchema,
  OrderOutForDeliverySchema,
  OrderDeliveredSchema,
  OrderDeliveryFailedSchema,
  OrderDeliveryRetryAuthorizedSchema,
  OrderDeliveryCancelledSchema,
  OrderCompletedSchema,
  OrderCancelledSchema,
  OrderCancelledAfterSaleSchema,
]);
export type OrderLifecycleEvent = z.infer<typeof OrderLifecycleEventSchema>;

/** Repeat intent is verified against a freshly rebuilt hub preview before it is stored. */
export const PreviousOrderRepeatedSchema = z
  .object({
    type: z.literal('PreviousOrderRepeated'),
    sourceOrderId: z.uuid(),
    sourceRevision: z.number().int().positive(),
    menuVersionId: z.uuid(),
    previewHash: z.string().regex(/^[a-f0-9]{64}$/),
    cart: CartSchema,
  })
  .strict();

/** Events a terminal may send through POST /v1/orders/:id/revise (M3-T01). */
export const OrderEditEventSchema = z.discriminatedUnion('type', [
  LineAddedSchema,
  LineChangedSchema,
  LineVoidedSchema,
  AdjustmentAppliedSchema,
  AdjustmentRemovedSchema,
  ComplimentaryChangedSchema,
  FulfillmentSetSchema,
  CustomerSelectedSchema,
  CustomerTypedSchema,
  PreviousOrderRepeatedSchema,
  DeliveryAreaConfirmedSchema,
]);
export type OrderEditEvent = z.infer<typeof OrderEditEventSchema>;

/** Internal only: constructed from the hub's confirmed cash payment and current quote. */
export const OrderCashCapturedSchema = z
  .object({
    type: z.literal('OrderCashCaptured'),
    paymentId: z.uuid(),
    amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    capturedCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    totalCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine(
    (e) => e.amountCents <= e.capturedCents && e.capturedCents <= e.totalCents,
    'Capture must fit the confirmed order total',
  );

/** Every persisted order event body. */
export const OrderCardCapturedSchema = z
  .object({
    type: z.literal('OrderCardCaptured'),
    paymentId: z.uuid(),
    amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    capturedCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    totalCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    tipCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine(
    (e) => e.amountCents <= e.capturedCents && e.capturedCents <= e.totalCents,
    'Capture must fit the confirmed order total',
  );
/**
 * M6-T06 (ADR-0014): staff recorded that a card was charged for this order on the shop's own
 * card terminal. The hub writes it with the payment's journal; the POS charged nothing.
 */
export const OrderExternalCardRecordedSchema = z
  .object({
    type: z.literal('OrderExternalCardRecorded'),
    paymentId: z.uuid(),
    amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    capturedCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    totalCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine(
    (e) => e.amountCents <= e.capturedCents && e.capturedCents <= e.totalCents,
    'Payment must fit the confirmed order total',
  );
/**
 * ADR-0019 (owner, 2026-11-24): the credit on the customer's file paid for this order, a part
 * of the balance or all of it. Shaped as a recorded card payment; the hub writes it with the
 * payment's journal and the ledger entry that takes the credit off the file. It names no
 * customer: the order has one, and the ledger entry is the record.
 */
export const OrderCustomerCreditRecordedSchema = z
  .object({
    type: z.literal('OrderCustomerCreditRecorded'),
    paymentId: z.uuid(),
    amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    capturedCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    totalCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine(
    (e) => e.amountCents <= e.capturedCents && e.capturedCents <= e.totalCents,
    'Payment must fit the confirmed order total',
  );
/**
 * M6-T06b: a payment staff recorded was undone in full (wrong button, recorded by mistake, or
 * the money was given back). The order owes that amount again.
 */
export const OrderPaymentReversedSchema = z
  .object({
    type: z.literal('OrderPaymentReversed'),
    /** The recorded payment that was undone. */
    paymentId: z.uuid(),
    reversalId: z.uuid(),
    amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    /** What is still paid on the order after the undo. */
    capturedCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    totalCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine((e) => e.capturedCents < e.totalCents, 'An undo leaves a balance due');
/**
 * M6-T09: Stripe confirmed a card refund. The hub writes it with the refund's journal; the
 * order's sale and earlier payments stay as they were.
 */
export const OrderCardRefundedSchema = z
  .object({
    type: z.literal('OrderCardRefunded'),
    refundId: z.uuid(),
    paymentId: z.uuid(),
    amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    /** Every confirmed refund on the order, this one included. */
    refundedCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    /** Every captured payment on the order. */
    capturedCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine(
    (e) => e.amountCents <= e.refundedCents && e.refundedCents <= e.capturedCents,
    'Refunds must fit what was captured',
  );
export const OrderEventBodySchema = z.discriminatedUnion('type', [
  OrderDraftedSchema,
  PromiseEstimatedSchema,
  CustomerAssignedSchema,
  DeliveryZoneResolvedSchema,
  OrderCashCapturedSchema,
  OrderCardCapturedSchema,
  OrderExternalCardRecordedSchema,
  OrderCustomerCreditRecordedSchema,
  OrderPaymentReversedSchema,
  OrderTenderCorrectedSchema,
  OrderTenderRefundedSchema,
  OrderCardRefundedSchema,
  ...OrderEditEventSchema.options,
  ...OrderLifecycleEventSchema.options,
]);
export type OrderEventBody = z.infer<typeof OrderEventBodySchema>;
export type OrderEventType = OrderEventBody['type'];

/** A stored event: body plus the hub's envelope (§8.6). */
export const OrderEventSchema = z.object({
  eventId: z.uuid(),
  orderId: z.uuid(),
  locationId: z.string().min(1),
  /** Revision the event belongs to (all events of one revise call share it). */
  revision: z.number().int().min(1),
  /** Position in the order's stream, 1-based, gapless. */
  seq: z.number().int().min(1),
  deviceId: z.string().min(1),
  employeeId: z.string().nullable(),
  /** Device time. */
  occurredAt: IsoDateTime,
  /** Hub time. */
  recordedAt: IsoDateTime,
  event: OrderEventBodySchema,
});
export type OrderEvent = z.infer<typeof OrderEventSchema>;

// ---- Snapshot (what GET /v1/orders/:id returns) -------------------------------

const OrderSnapshotBaseSchema = z.object({
  delivery: DeliveryResolutionSchema.nullable().optional(),
  customer: OrderCustomerSchema.nullable().optional(),
  promise: PromiseEstimateSchema.optional(),
  id: z.uuid(),
  locationId: z.string().min(1),
  revision: z.number().int().min(1),
  channel: ChannelSchema,
  fulfillment: FulfillmentSchema,
  fulfillmentStatus: FulfillmentStatusSchema,
  /** Derived from payments (§8.4); UNPAID until M6. */
  paymentStatus: PaymentStatusSchema,
  /**
   * Allocated by the hub per business day (M3-T04); null until then. Q-79: null on a sent
   * order taken for a later business day until its day's first release (morning paper or
   * kitchen send); the business date is the day it is made on, null until then too.
   */
  displayNumber: z.number().int().min(1).nullable(),
  businessDate: z.iso.date().nullable(),
  cart: CartSchema,
  /** Pinned menu; an empty draft may adopt the latest menu when a reviewed repeat is confirmed. */
  menuVersionId: z.uuid(),
  pricedAt: IsoDateTime,
  /** Set by OrderSubmitted: the moment of sale (§4 principle 8); null for drafts. */
  submittedAt: IsoDateTime.nullable(),
  quote: QuoteResultSchema,
  createdBy: OrderActorSchema,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export const OrderSnapshotSchema = OrderSnapshotBaseSchema.superRefine((order, context) => {
  if (
    !order.quote.ok &&
    (!['DRAFT', 'CANCELLED'].includes(order.fulfillmentStatus) ||
      order.paymentStatus !== 'UNPAID' ||
      order.displayNumber !== null ||
      order.submittedAt !== null)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['quote'],
      message: 'Only an unsubmitted unpaid draft or its cancellation may have unknown prices',
    });
  }
});
export type OrderSnapshot = z.infer<typeof OrderSnapshotSchema>;
export type PricedOrderSnapshot = OrderSnapshot & { quote: QuoteOk };

/** Row of GET /v1/orders (the open-orders board, M3-T14, reads this). */
export const OrderSummarySchema = OrderSnapshotBaseSchema.pick({
  id: true,
  revision: true,
  channel: true,
  fulfillmentStatus: true,
  paymentStatus: true,
  displayNumber: true,
  businessDate: true,
  createdAt: true,
  updatedAt: true,
}).extend({
  fulfillmentType: FulfillmentTypeSchema,
  scheduledAt: IsoDateTime.nullable(),
  promisedAt: IsoDateTime.nullable().optional(),
  scheduledFireAt: IsoDateTime.nullable().optional(),
  scheduleTimeZone: z.string().optional(),
  scheduleIssue: z.string().nullable().optional(),
  totalCents: z.number().int().nullable(),
  lineCount: z.number().int().min(0),
  /**
   * Q-78 (owner 2026-11-22): what the counter adds to the bag for an order not yet finished:
   * the lines no kitchen station makes (salads, sides, drinks). The hub works it out from its
   * own routing; absent when there is nothing. Free items are not in it (owner, 2026-11-24:
   * on the driver's receipt only); a reader skips an entry marked `free` from an older hub.
   */
  counterItems: z
    .array(
      z.object({
        quantity: z.number().int().min(1),
        name: z.string().min(1),
        /** The line's choices as printed ("Ranch dressing", "NO CROUTONS"). */
        details: z.array(z.string()).optional(),
        free: z.boolean().optional(),
      }),
    )
    .optional(),
  /**
   * The customer's name, if any. Q-79: an order taken for a later day has no number until
   * its day, so staff name it by its day, time and customer ("Sat 6:00 PM · Dana").
   */
  customerName: z.string().nullable().optional(),
});
export type OrderSummary = z.infer<typeof OrderSummarySchema>;
/** One entry of `OrderSummary.counterItems`. */
export type CounterItem = NonNullable<OrderSummary['counterItems']>[number];

// ---- API bodies -----------------------------------------------------------------

export const CreateOrderRequestSchema = z.object({
  /**
   * The order id, when the device chose it (local-first rule: ids are made on
   * the device so an order started with the hub away keeps its identity when
   * it is replayed). Absent: the hub picks one. A second create with a used
   * id is a 409 ORDER_EXISTS.
   */
  id: z.uuid().optional(),
  channel: ChannelSchema,
  fulfillment: FulfillmentSchema,
  cart: CartSchema.default({ lines: [], couponCodes: [], declinedComplimentary: [] }),
  /** Device time of the action; the hub records its own time as well. */
  occurredAt: IsoDateTime.optional(),
  /** A menu version; from staff only the latest published is accepted (A2-03). Default: latest. */
  menuVersionId: z.uuid().optional(),
  /**
   * Accepted and ignored, kept for older clients: the hub decides "first order" from the
   * customer's history (audit 2026-11-19, A1-08).
   */
  isFirstOrder: z.boolean().default(false),
  /**
   * Who the order is for, attached in the same write (staff with CUSTOMER_VIEW only). The
   * hub resolves it exactly like a later `CustomerSelected` revision.
   */
  customer: CustomerSelectionSchema.optional(),
});
export type CreateOrderRequest = z.infer<typeof CreateOrderRequestSchema>;

export const ReviseOrderRequestSchema = z.object({
  /** The revision the client last saw; anything else is a 409 ORDER_REVISION_CONFLICT. */
  expectedRevision: z.number().int().min(1),
  events: z.array(OrderEditEventSchema).min(1).max(50),
  /** A manager approval (POST /v1/auth/override) when the batch voids a line the kitchen already has. */
  overrideId: z.uuid().optional(),
  occurredAt: IsoDateTime.optional(),
});
export type ReviseOrderRequest = z.infer<typeof ReviseOrderRequestSchema>;

export const SubmitOrderRequestSchema = z.object({
  expectedRevision: z.number().int().min(1),
  occurredAt: IsoDateTime.optional(),
});
export type SubmitOrderRequest = z.infer<typeof SubmitOrderRequestSchema>;

export const CancelOrderRequestSchema = z.object({
  expectedRevision: z.number().int().min(1),
  reason: z.string().min(1).max(200),
  occurredAt: IsoDateTime.optional(),
  /** Needed when the caller lacks ORDER_CANCEL and the order is past DRAFT. */
  overrideId: z.uuid().optional(),
});
export type CancelOrderRequest = z.infer<typeof CancelOrderRequestSchema>;

/** Steps after submit; the hub maps each to its lifecycle event and permission. */
export const FulfillmentActionSchema = z.enum([
  'FIRE',
  'READY',
  'PICKED_UP',
  'SERVED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'COMPLETED',
]);
export type FulfillmentAction = z.infer<typeof FulfillmentActionSchema>;

export const FulfillmentActionRequestSchema = z.object({
  expectedRevision: z.number().int().min(1),
  action: FulfillmentActionSchema,
  occurredAt: IsoDateTime.optional(),
});
export type FulfillmentActionRequest = z.infer<typeof FulfillmentActionRequestSchema>;
