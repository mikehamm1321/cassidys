import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PricingContextSchema,
  type AiOrderCreateRequest,
  type AiOrderResponse,
  type CustomerSelection,
  type Fulfillment,
  type OrderActor,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { clarifyForAgent, price } from '@cassidys/pricing';
import { AiOrderRequestStore, CustomerStore } from '@cassidys/database';
import { callerNameMatches, normalizeCustomerPhone } from '@cassidys/domain';
import { requestFingerprint } from '../idempotency/hash';
import { ApiError } from '../errors';
import { withLineIds } from './ai-diff';

/**
 * The one way an AI phone order is made on the hub (M7-T03b, M7-T13). The hub's own AI route
 * (`POST /v1/integrations/ai-orders`, an integration key) and the intake of phone orders
 * relayed by the hosted ordering service (ADR-0018) both call `createAiOrder`, so an order
 * is checked, priced, kept and matched the same way whichever door it came through: an
 * AI_PHONE draft that waits for a person (Q-41), the caller beside it in `ai_order_requests`.
 */

/** What `createAiOrder` needs of the hub (the Fastify app itself; read when used). */
export type AiOrderHub = Pick<
  FastifyInstance,
  'orders' | 'db' | 'menuSource' | 'clock' | 'idGen' | 'locationId' | 'location' | 'config'
>;

/**
 * Who is making the order:
 * - `key`: the hub's own AI route. The order id is derived from the key and the call id;
 *   the actor is `integration:<key id>`.
 * - `relay`: the ordering service handed the order over (M7-T13). Its id is the ordering
 *   service's; there is no key here (the agent's key lives on the ordering service), so the
 *   actor is `AI_RELAY_ACTOR` and the request row has no key, as for a web order. The total
 *   the caller was read is kept with it, so a restarted hub can still tell whether it differed.
 */
export type AiCreator =
  { by: 'key'; keyId: string } | { by: 'relay'; orderId: string; quotedTotalCents: number };

/** The hub writes relayed phone orders as this "device": never a person, never a key. */
export const AI_RELAY_ACTOR: OrderActor = { deviceId: 'integration:ai-relay', employeeId: null };

export interface AiCreated {
  /** False: the order already existed and this was the same request (answered as it stands). */
  created: boolean;
  snapshot: OrderSnapshot;
  response: AiOrderResponse;
}

/**
 * The order id for one (key, externalOrderId): the same call always names the same order,
 * a second guard behind the idempotency record (which expires). UUID version 8 layout.
 */
export function aiOrderId(keyId: string, externalOrderId: string): string {
  const h = createHash('sha256').update(`ai-order:${keyId}:${externalOrderId}`).digest('hex');
  const variant = ((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const NOTE_MAX = 500;
const SEPARATOR = ' · ';

/**
 * The order note: who the order is for (a first name, as on any pickup ticket) and the
 * agent's own note. The caller's phone stays in ai_order_requests, never on tickets.
 * Too long is refused, never cut (a cut could drop an allergy).
 */
export function orderNote(callerName: string | undefined, fulfillment: Fulfillment): string {
  const prefix = `AI phone order${callerName === undefined ? '' : ` for ${callerName}`}`;
  const own = fulfillment.note ?? '';
  if (own === '') return prefix;
  const room = NOTE_MAX - prefix.length - SEPARATOR.length;
  if (own.length > room)
    throw new ApiError(
      400,
      'AI_NOTE_TOO_LONG',
      `Keep the note to ${String(room)} characters or fewer`,
    );
  return `${prefix}${SEPARATOR}${own}`;
}

/** Errors from attaching a matched customer (M7-T06); the order is placed without one. */
const CUSTOMER_ERRORS = new Set([
  'CUSTOMER_VERSION_CONFLICT',
  'CUSTOMER_NOT_FOUND',
  'CUSTOMER_CONTACT_NOT_FOUND',
  'CUSTOMERS_UNAVAILABLE',
]);

/**
 * Whether a stored order is what this request would have created (cart and fulfillment,
 * ignoring line ids and the note the hub writes). Used only when the request record is
 * missing after a crash between creating the order and recording the request.
 */
function sameOrder(existing: OrderSnapshot, body: AiOrderCreateRequest): boolean {
  const shape = (cart: { lines: readonly object[]; declinedComplimentary: readonly string[] }) => ({
    lines: cart.lines.map((line) => {
      const { lineId: _lineId, ...rest } = line as { lineId?: string };
      return rest;
    }),
    declinedComplimentary: [...cart.declinedComplimentary],
  });
  const fulfillment = (f: Fulfillment) => ({ type: f.type, scheduledAt: f.scheduledAt ?? null });
  return (
    requestFingerprint('POST', 'ai-orders', {
      cart: shape(existing.cart),
      fulfillment: fulfillment(existing.fulfillment),
    }) ===
    requestFingerprint('POST', 'ai-orders', {
      cart: shape(body.cart),
      fulfillment: fulfillment(body.fulfillment),
    })
  );
}

export function aiStatusOf(snapshot: OrderSnapshot): AiOrderResponse['status'] {
  if (snapshot.fulfillmentStatus === 'DRAFT') return 'WAITING_FOR_STAFF';
  return snapshot.fulfillmentStatus === 'CANCELLED' ? 'CANCELLED' : 'SENT';
}

/** What the agent is answered about an order: the hub's order, its price and its status. */
export function aiAnswer(snapshot: OrderSnapshot, externalOrderId: string): AiOrderResponse {
  return {
    orderId: snapshot.id,
    externalOrderId,
    revision: snapshot.revision,
    status: aiStatusOf(snapshot),
    menuVersionId: snapshot.menuVersionId,
    quote: snapshot.quote,
  };
}

export function pickupOnly(type: Fulfillment['type']): void {
  if (type !== 'PICKUP')
    throw new ApiError(
      422,
      'AI_FULFILLMENT_NOT_SUPPORTED',
      'AI phone orders are pickup only for now; delivery comes with address matching',
    );
}

export function canonicalPhone(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null;
  try {
    return normalizeCustomerPhone(raw);
  } catch {
    return raw;
  }
}

/** As much of a cart as its size needs: how many of each line. */
export interface SizedCart {
  lines: readonly { quantity?: number }[];
}

/** The AI order helpers the routes and the relay intake share, bound to one hub. */
export function aiOrderTools(hub: AiOrderHub) {
  const orders = () => {
    if (hub.orders === undefined)
      throw new ApiError(503, 'ORDERS_UNAVAILABLE', 'Orders need the hub database', {
        retryable: true,
      });
    return hub.orders;
  };
  const requestStore = () => {
    if (hub.db === undefined)
      throw new ApiError(503, 'ORDERS_UNAVAILABLE', 'Orders need the hub database', {
        retryable: true,
      });
    return new AiOrderRequestStore(hub.db);
  };
  /** Now, in the shop's time zone (a closed store's answer says when it opens). */
  const when = () => ({ at: hub.clock.now().toISOString(), timeZone: hub.location.timeZone });
  /** The context the hub prices orders with (order creation uses the same). */
  const pricingContext = (type: Fulfillment['type']) =>
    PricingContextSchema.parse({
      locationId: hub.locationId,
      at: hub.clock.now().toISOString(),
      channel: 'AI_PHONE',
      fulfillmentType: type,
      // The same time zone order creation prices with (hours, timed prices).
      timeZone: hub.location.timeZone,
    });
  /**
   * An order that cannot be priced (M7-T04): price the agent's own cart again with the
   * same menu, so every path points into what it sent, and answer each problem with a
   * question and options for the caller. Anything else is rethrown as it was.
   */
  const explained = async (
    error: unknown,
    cart: AiOrderCreateRequest['cart'],
    type: Fulfillment['type'],
    menuVersionId: string | undefined,
  ): Promise<never> => {
    if (!(error instanceof ApiError && error.code === 'ORDER_NOT_PRICEABLE')) throw error;
    const menu =
      menuVersionId === undefined
        ? await hub.menuSource.latest(hub.locationId)
        : await hub.menuSource.byId(menuVersionId);
    if (menu === undefined) throw error;
    const result = price({ ...cart, couponCodes: [] }, menu.document, pricingContext(type));
    if (result.ok) throw error;
    throw ApiError.unprocessable('ORDER_NOT_PRICEABLE', error.message, {
      details: {
        errors: result.errors,
        clarifications: clarifyForAgent(result.errors, cart, menu.document, when()),
      },
    });
  };

  /**
   * Customers on file with the caller's phone (M7-T06), and the one to attach: only when
   * the phone matches exactly one customer here and the name the caller gave is in that
   * customer's name. A phone alone never attaches (another household member may call);
   * the hub never creates or edits customer records for the agent.
   */
  const callerMatch = async (caller: AiOrderCreateRequest['caller']) => {
    if (caller.phone === undefined || hub.db === undefined) return { matches: [] };
    let phone: string;
    try {
      phone = normalizeCustomerPhone(caller.phone);
    } catch {
      return { matches: [] };
    }
    const matches = await new CustomerStore(hub.db, hub.clock, hub.idGen).phoneMatches(
      hub.locationId,
      phone,
      3,
    );
    const only = matches.length === 1 ? matches[0] : undefined;
    return {
      matches,
      ...(only !== undefined && callerNameMatches(caller.name, only.name)
        ? {
            attach: {
              customerId: only.customerId,
              customerVersion: only.version,
              phoneId: only.contactId,
            },
          }
        : {}),
    };
  };

  /** An order bigger than the agent may take is for staff: the caller is transferred. */
  const itemsIn = (cart: SizedCart) => cart.lines.reduce((n, l) => n + (l.quantity ?? 1), 0);
  /**
   * The item limit needs no price, so it is checked on every cart, priced or not: a cart the
   * hub cannot price right now (the last-order time has passed, an item left the menu) must
   * not slip past it (review of 2026-11-19). Both doors use it: the hub's own route and the
   * relay intake.
   */
  const withinItems = (cart: SizedCart) => {
    withinSize(cart, 0);
  };
  const withinSize = (cart: SizedCart, totalCents: number) => {
    const items = itemsIn(cart);
    if (items > hub.config.AI_ORDER_MAX_ITEMS || totalCents > hub.config.AI_ORDER_MAX_TOTAL_CENTS)
      throw ApiError.unprocessable(
        'AI_ORDER_TOO_LARGE',
        `This order is larger than the phone agent may take (over ${String(hub.config.AI_ORDER_MAX_ITEMS)} items or $${(hub.config.AI_ORDER_MAX_TOTAL_CENTS / 100).toFixed(2)}): transfer the caller to staff`,
        { details: { items, totalCents } },
      );
  };

  return {
    orders,
    requestStore,
    when,
    pricingContext,
    explained,
    callerMatch,
    withinItems,
    withinSize,
  };
}

const changedOrder = () =>
  new ApiError(
    409,
    'AI_ORDER_CHANGED',
    'This call id already has a different order; revise it or use a new call id',
  );

/**
 * Makes one AI phone order (M7-T03b, M7-T13): pickup only, within the agent's size (Q-46),
 * a note that fits, priced by the hub as an AI_PHONE draft that waits for a person (Q-41),
 * the caller kept in `ai_order_requests` (never on tickets), a customer attached only when
 * the phone and name both fit (M7-T06).
 *
 * Safe to call twice with the same order: the second call answers the stored order as it
 * stands (`created: false`) when it is the same request, and is refused (409
 * `AI_ORDER_CHANGED`) when it differs. A cart the hub cannot price is refused with the
 * clarifications for the caller (422 `ORDER_NOT_PRICEABLE`, M7-T04); nothing is stored.
 *
 * `onWrite` is called just before the order is written: an error after it may have left an
 * order behind; an error before it never did.
 */
export async function createAiOrder(
  hub: AiOrderHub,
  creator: AiCreator,
  body: AiOrderCreateRequest,
  options: { onWrite?: () => void } = {},
): Promise<AiCreated> {
  const tools = aiOrderTools(hub);
  pickupOnly(body.fulfillment.type);
  tools.withinItems(body.cart);
  const latest = await hub.menuSource.latest(hub.locationId);
  if (latest !== undefined) {
    // The same menu and moment the order is about to be priced with: a cart this cannot
    // price is refused by the order service too, so nothing unpriced gets past the limit.
    const sized = price(
      { ...body.cart, couponCodes: [] },
      latest.document,
      tools.pricingContext(body.fulfillment.type),
    );
    if (sized.ok) tools.withinSize(body.cart, sized.totalCents);
  }
  const note = orderNote(body.caller.name, body.fulfillment);
  const relay = creator.by === 'relay';
  const id = relay ? creator.orderId : aiOrderId(creator.keyId, body.externalOrderId);
  const actor: OrderActor = relay
    ? AI_RELAY_ACTOR
    : { deviceId: `integration:${creator.keyId}`, employeeId: null };
  const requestHash = requestFingerprint('POST', 'ai-orders', body);
  const requests = tools.requestStore();
  const orders = tools.orders();
  const record = () =>
    requests.record(
      hub.locationId,
      {
        orderId: id,
        keyId: relay ? null : creator.keyId,
        externalOrderId: body.externalOrderId,
        requestHash,
        callerName: body.caller.name ?? null,
        // M10-T08: stored in the customer form (+1…), so an erasure or export of the
        // customer with this number finds it; a number that does not parse stays as given.
        callerPhone: canonicalPhone(body.caller.phone),
        // M7-T13: what the caller was read, so a restarted hub still knows whether it differed.
        ...(relay ? { quotedTotalCents: creator.quotedTotalCents } : {}),
      },
      hub.clock.now(),
    );
  const place = (customer?: NonNullable<CustomerSelection>) => {
    options.onWrite?.();
    return orders.create(
      {
        id,
        channel: 'AI_PHONE',
        fulfillment: { ...body.fulfillment, note },
        // Hub line ids, so a later revision can name each line.
        cart: { ...body.cart, lines: withLineIds(body.cart.lines, new Set()), couponCodes: [] },
        isFirstOrder: false,
      },
      actor,
      customer === undefined ? {} : { customer },
    );
  };
  try {
    const { attach } = await tools.callerMatch(body.caller).catch(() => ({ attach: undefined }));
    let snapshot: OrderSnapshot;
    try {
      snapshot = await place(attach);
    } catch (error) {
      // The attach is best-effort: a customer record that changed or cannot be read
      // never fails the order, and the agent never hears about customer records.
      if (!(attach && error instanceof ApiError && CUSTOMER_ERRORS.has(error.code))) throw error;
      snapshot = await place();
    }
    await record();
    return { created: true, snapshot, response: aiAnswer(snapshot, body.externalOrderId) };
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'ORDER_EXISTS'))
      return await tools.explained(error, body.cart, body.fulfillment.type, undefined);
    // The idempotency record expired (or the relay handed the same order over twice) but
    // the order exists: never a second order. The same request answers it as it stands
    // now; a different request is refused.
    const existing = await orders.get(id);
    if (existing?.createdBy.deviceId !== actor.deviceId) throw error;
    const saved = relay
      ? await requests.byOrderId(hub.locationId, id)
      : await requests.byExternalId(hub.locationId, creator.keyId, body.externalOrderId);
    if (saved === undefined) {
      // Created, but the crash came before the request was recorded: accept this
      // request only if it is the same order.
      if (!sameOrder(existing, body)) throw changedOrder();
      await record();
    } else if (saved.requestHash !== requestHash) throw changedOrder();
    return {
      created: false,
      snapshot: existing,
      response: aiAnswer(existing, body.externalOrderId),
    };
  }
}
