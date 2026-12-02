import {
  maskCardNumbers,
  OnlineOrderForHubSchema,
  type CreateOrderRequest,
  type CustomerMessageContent,
  type OnlineOrderForHub,
  type OnlineOrderRequest,
  type OnlineOrderResult,
  type QuoteResult,
  type OrderActor,
  type OrderSnapshot,
  type PublishedMenu,
} from '@cassidys/contracts';
import type { Clock } from '@cassidys/domain';
import { withLineIds } from '../orders/ai-diff';

/**
 * M8-T02 (ADR-0015, docs/specifications/ONLINE_ORDERING.md): the hub's side of online
 * ordering. The hub always calls out: it tells the ordering service it is here, pushes the
 * published menu, takes each new online order, creates it as a hub order exactly once and
 * reports the answer. Nothing calls into the shop.
 *
 * An online order arrives as a WEB draft that waits for a person, as an AI phone order does
 * (Q-41): staff look at it and send it to the kitchen, or cancel it. The customer is told
 * "accepted" only once a person sent it, and is never left without an answer: every order
 * the hub claimed is answered within `answerWithinMs`.
 */

/** The ordering service, as the hub uses it. `GONE`: it no longer wants this from the hub. */
export interface OrderingClient {
  /** Answers the menu version the service holds (null: none), so a lost menu is sent again. */
  heartbeat(body: {
    accepting: boolean;
    delivery: boolean;
    /** M8-T07b: the shop can text a customer about their order right now. */
    texts: boolean;
    /** M7-T13: said only by a hub that takes AI phone orders through the service. */
    phoneOrders?: boolean;
  }): Promise<{ menuVersionId: string | null }>;
  pushMenu(menu: {
    versionId: string;
    version: number;
    publishedAt: string;
    storeName: string;
    phone: string | null;
    timeZone: string;
    document: PublishedMenu['document'];
  }): Promise<void>;
  /** Rows as the service sent them: each is checked on its own before it is used. */
  orders(): Promise<unknown[]>;
  /**
   * `CLOSED`: the service closed the order because the hub never answered it, or has
   * forgotten it (wave 24, `ORDER_CLOSED_UNANSWERED` / 404): the customer was told to call.
   * Claiming an order the hub already holds changes nothing on the service.
   */
  claim(id: string): Promise<'CLAIMED' | 'GONE' | 'CLOSED'>;
  result(id: string, result: OnlineOrderResult): Promise<'OK' | 'GONE' | 'CLOSED'>;
}

/** What the intake needs of the hub's orders. */
export interface IntakeOrders {
  get(id: string): Promise<OrderSnapshot | undefined>;
  create(request: CreateOrderRequest, actor: OrderActor): Promise<OrderSnapshot>;
  /** The cart's price today as a pickup, creating nothing. Not ok: it cannot be made. */
  pickupPrice(cart: CreateOrderRequest['cart']): Promise<QuoteResult>;
  /**
   * Keeps who ordered (name, phone) beside the order, where the customer export, erasure
   * and retention already look (M10-T08): never in the order's note or events. Once per
   * order; saying it again changes nothing.
   */
  rememberContact(
    orderId: string,
    contact: {
      name: string;
      phone: string;
      address?: OnlineOrderRequest['address'];
      /** What the website quoted, so staff see when the shop's total has moved away from it. */
      quotedTotalCents?: number;
    },
  ): Promise<void>;
  /**
   * Cancels the intake's own draft at that revision. Refused (an error with a `code`) when
   * it is no longer a draft, moved on, or, unless `evenIfTouched`, when a person at the
   * shop has changed it.
   */
  cancelDraft(
    id: string,
    expectedRevision: number,
    actor: OrderActor,
    reason: string,
    evenIfTouched: boolean,
  ): Promise<OrderSnapshot>;
  /**
   * Whether a person at the shop (a staff member, not the intake's own hand-back or any
   * other automatic process) cancelled this order. Only such a cancel is texted.
   */
  cancelledByPerson(id: string): Promise<boolean>;
  /**
   * Ids of the unsent drafts this intake wrote that are still waiting on the POS (any day).
   * Absent: the hub does not look for drafts the website has stopped listing.
   */
  heldDrafts?(): Promise<string[]>;
  /**
   * N-11: how many open web drafts this intake wrote (see `OnlineIntakeOptions.maxOpenDrafts`
   * for what "open" means) were created at or after `since`. Absent: the hub has no lock of
   * its own on drafts (the website's waiting cap still holds).
   */
  openDrafts?(since: Date): Promise<number>;
}

export interface OnlineIntakeOptions {
  client: OrderingClient;
  orders: IntakeOrders;
  latestMenu: () => Promise<PublishedMenu | undefined>;
  clock: Clock;
  store: { name: string; phone: string | null; timeZone: string };
  /** Whether the shop takes online orders right now (a closed day, a manager's pause). */
  accepting: () => boolean | Promise<boolean>;
  /**
   * M7-T13: whether AI phone orders are taken through the service right now. Given only when
   * that is switched on; separate from `accepting` (the website may be closed while it is on).
   */
  phoneOrders?: () => boolean | Promise<boolean>;
  /** A draft nobody at the shop has touched after this long is handed back. Default 10 min. */
  confirmWithinMs?: number;
  /** Every claimed order is answered by then, whatever state its draft is in. Default 20 min. */
  answerWithinMs?: number;
  /**
   * N-11 (review finding S-2): at most this many open web drafts at once (default 40, the
   * website's own waiting cap). Beyond it an order is refused with `REFUSED.NOT_TAKEN` before
   * anything is created. "Open": a WEB draft written by this intake (never one a person
   * started, never another channel) that is still a DRAFT (not sent, not cancelled) and was
   * created within `answerWithinMs`: the intake hands back every draft of its own by then,
   * so an older one still a draft is in a person's hands or stuck on a closed day (where
   * nothing can change it), and must not hold the lock shut for ever.
   */
  maxOpenDrafts?: number;
  onError?: (error: unknown, orderId: string | null) => void;
  /** Whether the shop takes delivery orders from the website right now. Default: never. */
  delivery?: () => Promise<boolean>;
  /** M8-T07b order texts. Absent: the hub says it cannot text and queues nothing. */
  texts?: IntakeTexts;
}

/** Order texts, as the intake uses them (`CustomerMessages`, with the shop filled in). */
export interface IntakeTexts {
  /** Switched on by the shop and a provider configured: what the website's checkbox follows. */
  available: () => Promise<boolean>;
  /** Queues one text if every rule holds (`CustomerMessages.enqueue`); it may refuse or throw. */
  enqueue: (message: {
    orderId: string;
    optIn: boolean;
    phone: string;
    content: CustomerMessageContent;
  }) => Promise<unknown>;
}

export interface IntakePass {
  reached: boolean;
  menuPushed: boolean;
  created: number;
  accepted: number;
  refused: number;
  /** Drafts cancelled because the website closed their order unanswered. */
  closed: number;
}

/** The hub writes online orders as this "device": never a person, never an integration key. */
export const ONLINE_ACTOR: OrderActor = {
  deviceId: 'integration:online-ordering',
  employeeId: null,
};
export const WEB_CANCEL_PREFIX = 'Online ordering: ';
/** Why such a draft was cancelled, on its OrderCancelled event (staff read it in the history). */
export const CLOSED_UNANSWERED_REASON = `${WEB_CANCEL_PREFIX}the website closed this order unanswered`;

const CALL_US = 'Please call the shop.';
const REFUSED = {
  NOT_AVAILABLE: `Something in this order is not available right now. ${CALL_US}`,
  NOT_TAKEN: `The shop could not take this order. ${CALL_US}`,
  NOT_CONFIRMED: `The shop did not confirm this order in time. ${CALL_US}`,
  CANCELLED: `The shop cancelled this order. ${CALL_US}`,
  DELIVERY: `The shop is not taking delivery orders online right now. ${CALL_US}`,
  PRICE: 'A price changed while you were ordering. Please check the menu and order again.',
  CLOSED: `The shop has closed for the day. ${CALL_US}`,
  TIME: 'The time you chose has passed. Please order again.',
} as const;

/** Customer-typed text for a note: one line, no control characters, none of our separators. */
const plain = (text: string, max: number): string =>
  text
    // eslint-disable-next-line no-control-regex -- strip control characters typed or pasted by a customer
    .replace(/[\u0000-\u001f\u007f·]+/g, ' ')
    .replace(/ +/g, ' ')
    .trim()
    .slice(0, max);

const dollars = (cents: number): string =>
  `$${String(Math.trunc(cents / 100))}.${String(cents % 100).padStart(2, '0')}`;

/**
 * What staff read on the board and the ticket: that it is a web order, that it is not paid
 * and how it will be, the total the customer agreed to, and for whom. The phone number is
 * not here (it never goes on a ticket); it is kept beside the order (`rememberContact`).
 * The words before the name are ours, so a customer cannot type their way into looking paid.
 */
export function webOrderNote(order: OnlineOrderForHub): string {
  const { customer, payment, fulfillment } = order.request;
  const pay = payment === 'AT_PICKUP' ? 'NOT PAID: pays at pickup' : 'NOT PAID: pays the driver';
  // Masked again after the tidying above joined what the customer split over lines.
  const own = maskCardNumbers(plain(fulfillment.note ?? '', 300));
  const kind = fulfillment.type === 'DELIVERY' ? 'WEB ORDER · DELIVERY' : 'WEB ORDER';
  return `${kind} · ${pay} · quoted ${dollars(order.quotedTotalCents)} · for ${maskCardNumbers(plain(customer.name, 60))}${own === '' ? '' : ` · note: ${own}`}`;
}

const statusOf = (error: unknown): number | undefined =>
  typeof error === 'object' && error !== null && 'statusCode' in error
    ? Number(error.statusCode)
    : undefined;
const codeOf = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
/** The database's refusal of any write on a closed business day. */
const dayClosed = (error: unknown): boolean =>
  codeOf(error) === 'PBD01' || codeOf(error) === 'BUSINESS_DAY_CLOSED';
/** A cancel that lost to a person: they sent it, cancelled it, changed it or are in it. */
const LOST_TO_STAFF = new Set([
  'ORDER_REVISION_CONFLICT',
  'AI_ORDER_SENT',
  'AI_ORDER_CANCELLED',
  'AI_ORDER_IN_REVIEW',
]);

export class OnlineIntake {
  /** When this process first saw each open order, on the hub's own clock. */
  private readonly firstSeen = new Map<string, number>();
  /**
   * Drafts of ours the service's list did not hold on the last pass that reached it. Only
   * one missing on two passes in a row is asked about (a draft is never cancelled for
   * missing from a single answer).
   */
  private unlisted = new Set<string>();
  /** Drafts on a closed business day: the database refuses any change to them. */
  private readonly cannotCancel = new Set<string>();
  /**
   * N-11: open web drafts as counted once in this pass (undefined until the first order of
   * the pass needs it), plus each draft the pass created since.
   */
  private openDrafts: number | undefined;
  /** When the ordering service last answered a heartbeat (for the staff's status line). */
  lastReachedAt: Date | undefined;

  constructor(private readonly options: OnlineIntakeOptions) {}

  /** One pass: heartbeat, menu, then every order the service still wants from the hub. */
  async runOnce(): Promise<IntakePass> {
    const o = this.options;
    const pass: IntakePass = {
      reached: false,
      menuPushed: false,
      created: 0,
      accepted: 0,
      refused: 0,
      closed: 0,
    };
    let rows: unknown[];
    try {
      // Delivery is offered online only while the shop has switched it on.
      const beat = await o.client.heartbeat({
        accepting: await o.accepting(),
        delivery: await this.delivers(),
        texts: await this.canText(),
        ...(o.phoneOrders === undefined ? {} : { phoneOrders: await o.phoneOrders() }),
      });
      pass.reached = true;
      this.lastReachedAt = o.clock.now();
      try {
        // Compared with what the service says it has: one that lost its menu gets it again.
        const menu = await o.latestMenu();
        if (menu !== undefined && menu.id !== beat.menuVersionId) {
          await o.client.pushMenu({
            versionId: menu.id,
            version: menu.version,
            publishedAt: menu.publishedAt,
            storeName: o.store.name,
            phone: o.store.phone,
            timeZone: o.store.timeZone,
            document: menu.document,
          });
          pass.menuPushed = true;
        }
      } catch (error) {
        // A menu that could not be pushed must not keep orders already placed from the shop.
        o.onError?.(error, null);
      }
      rows = await o.client.orders();
    } catch (error) {
      // The service is away: nothing to do until the next pass. A draft is counted as
      // missing again only from lists the service gives once it is back.
      o.onError?.(error, null);
      this.unlisted.clear();
      return pass;
    }
    const seen = new Set<string>();
    // Counted again in every pass: staff send and cancel drafts in between.
    this.openDrafts = undefined;
    // Every row the service lists (it caps the list itself): none waits behind another.
    for (const row of rows) {
      // Each row on its own: one the hub cannot read never hides the others.
      const parsed = OnlineOrderForHubSchema.safeParse(row);
      if (!parsed.success) {
        o.onError?.(new Error('an online order the hub could not read was skipped'), null);
        continue;
      }
      const order = parsed.data;
      seen.add(order.id);
      if (!this.firstSeen.has(order.id)) this.firstSeen.set(order.id, o.clock.nowMs());
      try {
        await this.advance(order, pass);
      } catch (error) {
        o.onError?.(error, order.id);
      }
    }
    // Orders the service no longer lists are finished: forget when they were first seen.
    for (const id of this.firstSeen.keys()) if (!seen.has(id)) this.firstSeen.delete(id);
    // Unread rows make the list incomplete: a draft missing from it proves nothing.
    if (seen.size === rows.length) await this.sweepUnlisted(seen, pass);
    else this.unlisted.clear();
    return pass;
  }

  /**
   * A draft of ours whose order the service no longer lists (backlog 5): the service closes
   * an order the hub never answered after 12 hours and drops it from the list, and the
   * customer is told to call. Its draft must not stay on the POS where staff could still
   * send it. Missing from one list is not enough (the list is capped and a pass may race a
   * new order): only a draft missing on two passes in a row is asked about, by claiming it
   * again, and only the service's own "closed unanswered" or "not found" cancels it. A
   * service that does not answer, or still holds the order, changes nothing.
   */
  private async sweepUnlisted(listed: Set<string>, pass: IntakePass): Promise<void> {
    const o = this.options;
    if (o.orders.heldDrafts === undefined) return;
    let held: string[];
    try {
      held = await o.orders.heldDrafts();
    } catch (error) {
      o.onError?.(error, null);
      return;
    }
    const missing = new Set(held.filter((id) => !listed.has(id)));
    const before = this.unlisted;
    this.unlisted = missing;
    for (const id of missing) {
      if (!before.has(id) || this.cannotCancel.has(id)) continue;
      try {
        const said = await o.client.claim(id);
        if (said === 'CLOSED') await this.closeUnanswered(id, pass);
      } catch (error) {
        // Unreachable now: asked again on the next pass that reaches the service.
        o.onError?.(error, id);
      }
    }
  }

  /**
   * Cancels our unsent draft for an order the service closed unanswered, through the same
   * cancel as any hand-back. Nothing is answered (the service takes no answer any more) and
   * nothing is texted. A draft a person sent, or one that is not ours, is left alone.
   */
  private async closeUnanswered(id: string, pass: IntakePass): Promise<void> {
    const o = this.options;
    const hub = await o.orders.get(id);
    if (hub?.createdBy.deviceId !== ONLINE_ACTOR.deviceId) return;
    if (hub.fulfillmentStatus !== 'DRAFT') return;
    try {
      await o.orders.cancelDraft(id, hub.revision, ONLINE_ACTOR, CLOSED_UNANSWERED_REASON, true);
      pass.closed += 1;
      this.unlisted.delete(id);
    } catch (error) {
      // A person is sending or changing it right now: the next pass looks again.
      if (LOST_TO_STAFF.has(codeOf(error) ?? '')) return;
      // Its business day is closed: nobody can send it any more. Not asked about again.
      if (dayClosed(error)) {
        this.cannotCancel.add(id);
        return;
      }
      throw error;
    }
  }

  /** N-11: whether the open web drafts are at `maxOpenDrafts` (counted once a pass). */
  private async draftsFull(): Promise<boolean> {
    const o = this.options;
    if (o.orders.openDrafts === undefined) return false;
    this.openDrafts ??= await o.orders.openDrafts(
      new Date(o.clock.nowMs() - (o.answerWithinMs ?? 20 * 60_000)),
    );
    return this.openDrafts >= (o.maxOpenDrafts ?? 40);
  }

  /** Switched on by the shop, and the menu has a delivery area to price it with. */
  private async delivers(): Promise<boolean> {
    if ((await this.options.delivery?.()) !== true) return false;
    const menu = await this.options.latestMenu();
    return menu?.document.delivery.zones.some((zone) => zone.active) === true;
  }

  /** A switch that cannot be read means no texts; it never stops the pass. */
  private async canText(): Promise<boolean> {
    try {
      return (await this.options.texts?.available()) === true;
    } catch {
      return false;
    }
  }

  /**
   * M8-T07b: queue the text for an answer the service has taken (only one a person at the
   * shop caused: see `answer`). Whether one is really
   * queued (opt-in, the shop's switch, a provider, a US number) is `enqueue`'s decision.
   * Nothing here can fail the intake: the customer's page already shows the answer.
   */
  private async text(order: OnlineOrderForHub, content: CustomerMessageContent): Promise<void> {
    const texts = this.options.texts;
    if (texts === undefined) return;
    try {
      await texts.enqueue({
        orderId: order.id,
        optIn: order.request.textOptIn === true,
        phone: order.request.customer.phone,
        content,
      });
    } catch {
      // Our own words only: the queue's error may hold the number (a database's detail line).
      this.options.onError?.(new Error('an order text could not be queued'), order.id);
    }
  }

  private async advance(order: OnlineOrderForHub, pass: IntakePass): Promise<void> {
    const o = this.options;
    // Claim first: an order the service already let expire is never created here.
    if (order.status === 'RECEIVED') {
      const claimed = await o.client.claim(order.id);
      // Closed unanswered in between: a draft of ours (a restored hub) must not stay.
      if (claimed === 'CLOSED') await this.closeUnanswered(order.id, pass);
      if (claimed !== 'CLAIMED') return;
    }
    /**
     * Tell the service, then (M8-T07b) queue the text that says the same. `text`: what to
     * text, or `null` for none. Only an outcome a person at the shop caused is ever texted
     * (sent to the kitchen, or cancelled by staff): anyone can type any number on the
     * website, so a refusal the hub decides by itself must never make the shop text it.
     * Only after the service took the answer, so a text never says what the customer's
     * page does not; `GONE` means the page already shows something else.
     */
    const answer = async (
      result: OnlineOrderResult,
      text: CustomerMessageContent | null = null,
    ): Promise<void> => {
      const taken = await o.client.result(order.id, result);
      if (result.outcome === 'ACCEPTED') pass.accepted += 1;
      else pass.refused += 1;
      if (taken === 'OK' && text !== null) await this.text(order, text);
      // The service closed it unanswered: whatever draft of ours is still unsent goes too.
      if (taken === 'CLOSED') await this.closeUnanswered(order.id, pass);
    };
    const wantsDelivery = order.request.fulfillment.type === 'DELIVERY';
    const contact = {
      name: plain(order.request.customer.name, 60),
      phone: order.request.customer.phone,
      quotedTotalCents: order.quotedTotalCents,
      // The typed address goes with the contact (erasable), never into the order itself.
      ...(wantsDelivery && order.request.address !== undefined
        ? { address: order.request.address }
        : {}),
    };
    // Deadlines run on the hub's clock from when the hub first had the order, never on a
    // time the service wrote.
    const waited = o.clock.nowMs() - (this.firstSeen.get(order.id) ?? o.clock.nowMs());
    const overdue = waited > (o.answerWithinMs ?? 20 * 60_000);

    let hub = await o.orders.get(order.id);
    // The id is the customer's order id: an order with it that this intake did not write
    // is not ours to report on.
    if (hub !== undefined && hub.createdBy.deviceId !== ONLINE_ACTOR.deviceId) {
      // No text either: a queue row under this id would sit beside someone else's order.
      await answer({ outcome: 'REFUSED', reason: REFUSED.NOT_TAKEN }, null);
      return;
    }
    if (hub === undefined) {
      // Switched off since the customer ordered: nobody is there to drive it.
      if (wantsDelivery && !(await this.delivers())) {
        await answer({ outcome: 'REFUSED', reason: REFUSED.DELIVERY });
        return;
      }
      // A delivery has no price on the hub until a person attaches the address, so what a
      // pickup is checked for on its draft is checked here first: a cart the shop cannot
      // make, or one that already costs more than the customer agreed to before any fee.
      if (wantsDelivery) {
        let asPickup: QuoteResult;
        try {
          asPickup = await o.orders.pickupPrice({
            ...order.request.cart,
            lines: withLineIds(order.request.cart.lines, new Set()),
          });
        } catch (error) {
          if (overdue) {
            await answer({ outcome: 'REFUSED', reason: REFUSED.NOT_TAKEN });
            return;
          }
          throw error;
        }
        if (!asPickup.ok) {
          await answer({ outcome: 'REFUSED', reason: REFUSED.NOT_AVAILABLE });
          return;
        }
        if (asPickup.totalCents > order.quotedTotalCents) {
          await answer({ outcome: 'REFUSED', reason: REFUSED.PRICE });
          return;
        }
      }
      // N-11: a second lock on the website's waiting cap. Full: refused with the words the
      // intake already uses, nothing created, nothing texted (the hub decided, not a person).
      let full: boolean;
      try {
        full = await this.draftsFull();
      } catch (error) {
        if (overdue) {
          await answer({ outcome: 'REFUSED', reason: REFUSED.NOT_TAKEN });
          return;
        }
        throw error;
      }
      if (full) {
        await answer({ outcome: 'REFUSED', reason: REFUSED.NOT_TAKEN });
        return;
      }
      try {
        hub = await o.orders.create(
          {
            id: order.id,
            channel: 'WEB',
            // A delivery is drafted as one, with nobody attached: the hub will not let it be
            // sent until a person attaches the customer and an address inside a delivery
            // area, so it can never go out as a pickup by mistake.
            fulfillment: {
              type: wantsDelivery ? 'DELIVERY' : 'PICKUP',
              note: webOrderNote(order),
              // M8-T06b: wanted at a later time; the hub refuses one that has passed.
              ...(order.request.fulfillment.scheduledAt === undefined
                ? {}
                : { scheduledAt: order.request.fulfillment.scheduledAt }),
            },
            cart: {
              ...order.request.cart,
              lines: withLineIds(order.request.cart.lines, new Set()),
            },
            isFirstOrder: false,
          },
          ONLINE_ACTOR,
        );
        pass.created += 1;
        if (this.openDrafts !== undefined) this.openDrafts += 1;
      } catch (error) {
        if (dayClosed(error)) {
          await answer({ outcome: 'REFUSED', reason: REFUSED.CLOSED });
          return;
        }
        const status = statusOf(error);
        // The id is taken by an order this hub cannot show us (another shop's, or one a
        // crashed pass wrote): read once more; still nothing means it will never be ours.
        if (codeOf(error) === 'ORDER_EXISTS') {
          hub = await o.orders.get(order.id);
          if (hub?.createdBy.deviceId !== ONLINE_ACTOR.deviceId) {
            await answer({ outcome: 'REFUSED', reason: REFUSED.NOT_TAKEN }, null);
            return;
          }
        } else if (codeOf(error) === 'SCHEDULE_IN_PAST') {
          await answer({ outcome: 'REFUSED', reason: REFUSED.TIME });
          return;
        } else if (status !== undefined && status >= 400 && status < 500) {
          // The hub looked at the order and said no (an item gone): final.
          await answer({ outcome: 'REFUSED', reason: REFUSED.NOT_AVAILABLE });
          return;
        } else {
          // Anything else may pass (the database was busy): try again, but not forever.
          if (overdue) {
            await answer({ outcome: 'REFUSED', reason: REFUSED.NOT_TAKEN });
            return;
          }
          throw error;
        }
      }
    }

    if (hub.fulfillmentStatus === 'CANCELLED') {
      // Texted only when a person cancelled it, never for the intake's own hand-back whose
      // answer the service missed (found CANCELLED here on a later pass).
      // Unreadable: no text, but the customer is still answered.
      const byPerson = await o.orders.cancelledByPerson(hub.id).catch(() => false);
      await answer(
        { outcome: 'REFUSED', reason: REFUSED.CANCELLED },
        byPerson ? { kind: 'NOT_TAKEN' } : null,
      );
      return;
    }
    if (hub.fulfillmentStatus !== 'DRAFT') {
      // A person sent it: the kitchen is making it, and the customer pays what the hub priced.
      const totalCents = hub.quote.ok ? hub.quote.totalCents : order.quotedTotalCents;
      // The text says what the hub holds now (staff may have changed how or when), never
      // what was asked for.
      const said = {
        displayNumber: hub.displayNumber,
        totalCents,
        paid: hub.paymentStatus === 'PAID',
      };
      const delivery = hub.fulfillment.type === 'DELIVERY';
      const readyAt = hub.fulfillment.scheduledAt;
      await answer(
        { outcome: 'ACCEPTED', hubOrderId: hub.id, displayNumber: hub.displayNumber, totalCents },
        readyAt === undefined
          ? { kind: delivery ? 'ACCEPTED_DELIVERY' : 'ACCEPTED_PICKUP', ...said }
          : {
              kind: 'ACCEPTED_LATER',
              ...said,
              fulfillment: delivery ? 'DELIVERY' : 'PICKUP',
              readyAt,
              timeZone: o.store.timeZone,
            },
      );
      return;
    }

    // A draft of ours. Keep who ordered on record (a crash may have come before this).
    await o.orders.rememberContact(hub.id, contact);

    /** Take the draft back, then tell the customer. A person's decision always wins. */
    const handBack = async (why: string, reason: string, evenIfTouched: boolean): Promise<void> => {
      try {
        await o.orders.cancelDraft(
          hub.id,
          hub.revision,
          ONLINE_ACTOR,
          `${WEB_CANCEL_PREFIX}${why}`,
          evenIfTouched,
        );
      } catch (error) {
        // Sent, cancelled or being worked on by a person right now: the next pass sees which.
        if (LOST_TO_STAFF.has(codeOf(error) ?? '')) return;
        // The day closed under it: nobody can send it any more, so the customer is told.
        if (!dayClosed(error)) throw error;
      }
      await answer({ outcome: 'REFUSED', reason });
    };

    const untouched = hub.revision === 1;
    // The hub keeps a cart it cannot price as a draft for staff (ADR-0012). A customer
    // should not wait on one.
    // A web delivery waits for a person to attach the customer and the address: until
    // then the hub has no delivery area and therefore no price. That is expected.
    const awaitingAddress =
      wantsDelivery &&
      !hub.quote.ok &&
      hub.quote.errors.every((e) => e.code === 'DELIVERY_UNRESOLVED');
    if (!hub.quote.ok && untouched && !awaitingAddress) {
      await handBack('could not be priced', REFUSED.NOT_AVAILABLE, false);
      return;
    }
    // The customer agreed to a total. If the shop's own price is higher (the menu changed
    // in between), they are asked to order again rather than told a bigger number later.
    if (hub.quote.ok && untouched && hub.quote.totalCents > order.quotedTotalCents) {
      await handBack('price changed since the customer ordered', REFUSED.PRICE, false);
      return;
    }
    // Still waiting for a person. After a while the customer is better off calling. The
    // draft is cancelled first, so it can never be sent after they were told "no".
    const draftAge = o.clock.nowMs() - Date.parse(hub.createdAt);
    if (overdue || draftAge > (o.answerWithinMs ?? 20 * 60_000))
      await handBack('not confirmed in time', REFUSED.NOT_CONFIRMED, true);
    else if (draftAge > (o.confirmWithinMs ?? 10 * 60_000))
      await handBack('not confirmed in time', REFUSED.NOT_CONFIRMED, false);
  }
}
