import {
  PricingContextSchema,
  type CreateOrderRequest,
  type OrderActor,
  type OrderEventBody,
  type OrderSnapshot,
  type OrderSummary,
  type PublishedMenu,
  type ReviseOrderRequest,
} from '@cassidys/contracts';
import {
  OrderNotFoundError,
  OrderRevisionConflictError,
  type ListOrdersOptions,
  type OrderStore,
} from '@cassidys/database';
import {
  OrderEventError,
  applyOrderEvents,
  initialOrderState,
  type Clock,
  type IdGen,
  type OrderState,
} from '@cassidys/domain';
import { price } from '@cassidys/pricing';
import { ApiError } from '../errors';
import type { MenuSource } from '../menu/source';

export interface OrderServiceDeps {
  store: OrderStore;
  menuSource: MenuSource;
  clock: Clock;
  idGen: IdGen;
  locationId: string;
}

/**
 * Orders use case (M3-T01): fold events with the pure reducer, price the
 * cart with the one engine against the order's pinned menu version, and hand
 * the store a complete revision. Lifecycle rules beyond "closed orders are
 * frozen" arrive with M3-T03; staff identity with M3-T02.
 */
export class OrderService {
  constructor(private readonly deps: OrderServiceDeps) {}

  async create(request: CreateOrderRequest, actor: OrderActor): Promise<OrderSnapshot> {
    const { clock, idGen, locationId } = this.deps;
    const menu = await this.menuFor(request.menuVersionId);
    const drafted: OrderEventBody = {
      type: 'OrderDrafted',
      channel: request.channel,
      fulfillment: request.fulfillment,
      cart: request.cart,
    };
    const state = fold(() => initialOrderState(drafted));
    const now = clock.now();
    const quote = this.priceState(state, menu, now, request.isFirstOrder);
    const snapshot: OrderSnapshot = {
      id: idGen.next(),
      locationId,
      revision: 1,
      channel: state.channel,
      fulfillment: state.fulfillment,
      fulfillmentStatus: state.fulfillmentStatus,
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: null,
      cart: state.cart,
      menuVersionId: menu.id,
      pricedAt: now.toISOString(),
      quote,
      createdBy: actor,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    return this.deps.store.create({
      snapshot,
      events: [drafted],
      actor,
      occurredAt: request.occurredAt === undefined ? now : new Date(request.occurredAt),
    });
  }

  async revise(
    orderId: string,
    request: ReviseOrderRequest,
    actor: OrderActor,
  ): Promise<OrderSnapshot> {
    const current = await this.deps.store.get(orderId);
    if (current === undefined) throw ApiError.notFound('Order');
    if (current.revision !== request.expectedRevision) {
      throw conflict(orderId, request.expectedRevision, current.revision);
    }
    const state = fold(() =>
      applyOrderEvents(
        {
          channel: current.channel,
          fulfillment: current.fulfillment,
          cart: current.cart,
          fulfillmentStatus: current.fulfillmentStatus,
        },
        request.events,
      ),
    );
    const menu = await this.menuFor(current.menuVersionId);
    const now = this.deps.clock.now();
    const quote = this.priceState(state, menu, now, false);
    const snapshot: OrderSnapshot = {
      ...current,
      revision: current.revision + 1,
      fulfillment: state.fulfillment,
      fulfillmentStatus: state.fulfillmentStatus,
      cart: state.cart,
      pricedAt: now.toISOString(),
      quote,
      updatedAt: now.toISOString(),
    };
    try {
      return await this.deps.store.revise(orderId, request.expectedRevision, {
        snapshot,
        events: request.events,
        actor,
        occurredAt: request.occurredAt === undefined ? now : new Date(request.occurredAt),
      });
    } catch (error) {
      if (error instanceof OrderRevisionConflictError) {
        throw conflict(orderId, error.expectedRevision, error.actualRevision);
      }
      if (error instanceof OrderNotFoundError) throw ApiError.notFound('Order');
      throw error;
    }
  }

  get(orderId: string): Promise<OrderSnapshot | undefined> {
    return this.deps.store.get(orderId);
  }

  list(options: ListOrdersOptions): Promise<OrderSummary[]> {
    return this.deps.store.list(this.deps.locationId, options);
  }

  private async menuFor(menuVersionId: string | undefined): Promise<PublishedMenu> {
    const { menuSource, locationId } = this.deps;
    const menu =
      menuVersionId === undefined
        ? await menuSource.latest(locationId)
        : await menuSource.byId(menuVersionId);
    if (menu !== undefined) return menu;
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

  private priceState(
    state: OrderState,
    menu: PublishedMenu,
    now: Date,
    isFirstOrder: boolean,
  ): OrderSnapshot['quote'] {
    const ctx = PricingContextSchema.parse({
      locationId: this.deps.locationId,
      at: now.toISOString(),
      channel: state.channel,
      fulfillmentType: state.fulfillment.type,
      ...(state.fulfillment.deliveryZoneId === undefined
        ? {}
        : { deliveryZoneId: state.fulfillment.deliveryZoneId }),
      isFirstOrder,
    });
    const result = price(state.cart, menu.document, ctx);
    if (!result.ok) {
      throw ApiError.unprocessable(
        'ORDER_NOT_PRICEABLE',
        'The order cannot be priced as it stands; fix the listed problems and retry',
        { details: { errors: result.errors } },
      );
    }
    return { ...result, menuVersionId: menu.id };
  }
}

function fold<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof OrderEventError) {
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
