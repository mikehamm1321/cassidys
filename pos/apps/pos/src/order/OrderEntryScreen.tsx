import { pictureFor } from '../icons/FoodPictures';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  CartLine,
  Fulfillment,
  MenuDocument,
  MenuItem,
  OrderEditEvent,
  Permission,
  RefundReason,
} from '@cassidys/contracts';
import { comboWindowAt, OrderEventError } from '@cassidys/domain';
import { Button, PagedGrid, Sheet, Tile, TileGrid, useToast } from '@cassidys/ui';
import { ApiError, describeError, fireOrder, getOrderTenders } from '../api';
import { staffToken } from '../api/session';
import type { LocalOrder } from '../outbox/types';
import { isConfirmed, localFromSnapshot } from '../sync/localOrder';
import type { OrderClient, SendResult } from '../sync/orderClient';
import { LineSheet } from './LineSheet';
import { NoteSheet } from './NoteSheet';
import { OptionsSheet } from './OptionsSheet';
import { ItemOptionsPanel } from './ItemOptionsPanel';
import { approvalChallenge, OverrideSheet, overridable } from './OverrideSheet';
import { ReasonSheet } from './ReasonSheet';
import { SoldOutSheet } from './SoldOutSheet';
import { RefundSheet } from './RefundSheet';
import { Ticket } from './Ticket';
import { OrderActions } from './OrderActions';
import { DiscountSheet } from './discount/DiscountSheet';
import { chooseEvents, NEEDS_HUB, removeEvents } from './discount/discountTiles';
import { couponConflict, type CouponConflict } from './discount/couponConflict';
import { CouponConflictSheet } from './discount/CouponConflictSheet';
import { isHubAway } from '../sync/orderClient';
import { CardPaymentSheet } from './CardPaymentSheet';
import { PaySheet } from './PaySheet';
import { PaymentRecordSheet } from './PaymentRecordSheet';
import { NotUpToDate, refreshBeforePaying, useOrderRefresh } from './useOrderRefresh';
import { AiCallerCard } from './AiCallerCard';
import { AllergyNotice } from './AllergyNotice';
import { LastOrderBanner } from './LastOrderBanner';
import { DeliverySheet } from './DeliverySheet';
import { CustomerSheet } from '../customers/CustomerSheet';
import type { CallerReviewRequest } from '../customers/CallerInbox';
import { OrderHistorySheet } from '../customers/OrderHistorySheet';
import { menuView, money, priceRange } from './menuView';
import { newLineId } from './lineId';
import { draftLineView, ticketLines, ticketSpecials } from './ticketView';
import { LunchSheet } from './lunch/LunchSheet';
import { answered, comboOf, lunchStep, plainLine, type LunchFlow } from './lunch/lunchFlow';
import {
  comboRefusal,
  fitsSlot,
  forSlot,
  offeredSpecials,
  removeSpecialEvents,
  specialKey,
} from './lunch/lunchSpecials';
import type { PizzaLock, PizzaPreview } from '../builder';
import { ScheduleSheet } from '../orderType/ScheduleSheet';
import { TableNumberSheet } from '../orderType/TableNumberSheet';
import type { OrderTypeChoice } from '../orderType/TypeChoices';
import { FinishOrderSheet } from './finish/FinishOrderSheet';
import { CUSTOMER_REFUSALS, nextFinishStep, type FinishStep } from './finish/finishStep';
import {
  FinishPaySheet,
  resultGoesOn,
  type FinishChoice,
  type FinishStage,
  type Kitchen,
} from './finish/FinishPaySheet';
import {
  deniedText,
  newTenderPress,
  refusalText,
  useTenderPress,
  type TenderPress,
} from './finish/tenderPress';

/** Editing a line already on the ticket: the builder also offers Remove (wave 17). */
export interface PizzaEdit {
  /** Remove was pressed: the builder has settled as cancelled; take the line off. */
  onRemove: () => void;
}

/**
 * Hook for the pizza builder (M3-T08): build or edit a pizza line; undefined = cancelled.
 * Opening a builder while another is open settles the open one as cancelled first.
 */
export type BuildPizza = (
  item: MenuItem,
  initial?: CartLine,
  quantity?: number,
  edit?: PizzaEdit,
  /** A lunch special's pizza: only these sizes, build-your-own, no split (wave 21). */
  lock?: PizzaLock,
) => Promise<CartLine | undefined>;

export interface OrderEntryScreenProps {
  order: LocalOrder;
  menu: MenuDocument;
  client: OrderClient;
  /** The menu group to open first (the start screen tile that began this order). */
  initialCategoryId?: string | undefined;
  /**
   * The SP-1 order flow (POS_LAYOUT.md): one Pizza group whose tab is the pizza builder
   * beside the ticket, opened at once and fresh again after every pizza.
   */
  sp1?: boolean | undefined;
  /** The open pizza builder, shown in the work area beside the ticket. */
  builder?: ReactNode;
  /** The pizza being built, shown on the ticket as it takes shape. */
  draftLine?: PizzaPreview | null | undefined;
  /** Closes the open builder without adding anything. */
  onCancelBuilder?: (() => void) | undefined;
  /**
   * Adds the pizza being built, as its Next button would, and says whether it could (SP-1:
   * another tab finishes it).
   */
  onFinishBuilder?: (() => boolean) | undefined;
  buildPizza?: BuildPizza | undefined;
  customerAccess?: { employeeId: string; deviceId: string; canEdit: boolean } | undefined;
  callerReview?: CallerReviewRequest | undefined;
  onCallerReviewed?: (() => void) | undefined;
  /** The hub takes card payments and this cashier may collect them (CARD_COLLECT). */
  canPayByCard?: boolean | undefined;
  /**
   * This cashier may record how an order was paid: Cash, or Credit charged on the shop's own
   * card terminal (PAYMENT_RECORD; ADR-0014). Used when the hub itself takes no cards.
   */
  canRecordPayment?: boolean | undefined;
  /** The signed-in employee holds MENU_PUBLISH: may mark items sold out (M8-T08b, Q-64). */
  canSetSoldOut?: boolean | undefined;
  /** An item was marked sold out or back: fetch the menu again. */
  onMenuChanged?: (() => void) | undefined;
  /** The signed-in employee holds REFUND: may record a refund on a completed order. */
  canRefundPayment?: boolean | undefined;
  /**
   * The internet is down (ADR-0009): no new card payment starts; a payment already open can
   * still be followed (the price-hold path below).
   */
  cardsOffline?: boolean | undefined;
  /**
   * The hub is not answering (the shell's hub status): the discounts a manager must approve
   * are off, since an approval can only be given at the hub.
   */
  hubAway?: boolean | undefined;
  /** Changes on each health probe the hub answered well: a "Not up to date" ticket retries. */
  hubAnswered?: number | undefined;
  /** Bumped when the live feed says this order moved on and it could not be fetched. */
  hubMoved?: number | undefined;
  /** Every accepted or queued change (and every reload after a conflict) arrives here. */
  onOrderChanged: (order: LocalOrder) => void;
  /** The order was sent: to the kitchen, or into the queue when the hub is away. */
  onSent: (order: LocalOrder, queued: boolean) => void;
  /** Done editing an order that was sent earlier (its changes are already revisions). */
  onDone: () => void;
  /** The order was discarded (draft) or cancelled with a reason (sent). */
  onDiscarded: () => void;
  /**
   * Q-67: started with "Take an order": the draft is pickup in its data, but the type is not
   * chosen yet, so Send asks it in the Finish order step.
   */
  askOrderType?: boolean | undefined;
  /** The cashier chose the order type (at Finish order, or by changing it on the ticket). */
  onOrderTypeChosen?: (() => void) | undefined;
}

/**
 * The Finish order step in progress (before the Finish & pay sheet): how far it has gone.
 */
interface FinishState {
  /** `next`: work out the next step on the next render, once the order on screen is current. */
  step: FinishStep | 'next';
  deliveryReviewed: boolean;
  customerAsked: boolean;
}

type SheetState =
  /** With `lineId`: that ticket line's choices, open for a change (wave 17). */
  | { kind: 'options'; item: MenuItem; quantity: number; lineId?: string }
  | { kind: 'line'; lineId: string }
  | { kind: 'confirm-discard' }
  | { kind: 'cancel' }
  | { kind: 'note' }
  | { kind: 'discounts' }
  /** The Lunch specials sheet; with `flow`, a special being rung up or one of its lines changed. */
  | { kind: 'lunch'; flow?: LunchFlow | undefined }
  | { kind: 'sold-out' }
  | { kind: 'customer'; initialCustomerId?: string | undefined; initialPhone?: string | undefined }
  | { kind: 'history' }
  | { kind: 'delivery' }
  | {
      kind: 'card';
      revision: number;
      resumeOnly?: boolean;
      /** Opened by Done on Finish & pay: once paid, closing it goes on to the next order. */
      afterFinish?: boolean;
      /** The internet is down: follow an open payment, never start one (ADR-0009). */
      offline?: boolean;
    }
  | { kind: 'pay'; revision: number }
  | { kind: 'payment-record'; revision: number }
  | {
      kind: 'refund';
      reason?: RefundReason;
      /** Opened right after cancelling a card-paid order: closing it leaves the order. */
      afterCancel?: boolean;
    }
  | null;

/**
 * Card payments are offered for a sent, open order the hub has priced and that is not yet
 * fully paid. The hub decides the amount; the terminal only decides whether to show the
 * button. With changes still in this terminal's outbox the sheet can resume or cancel an
 * open card payment but not start one (the hub would refuse the stale revision).
 */
function payable(order: LocalOrder): boolean {
  const snapshot = order.snapshot;
  return (
    snapshot !== undefined &&
    snapshot.quote.ok &&
    snapshot.fulfillmentStatus !== 'DRAFT' &&
    snapshot.fulfillmentStatus !== 'COMPLETED' &&
    snapshot.fulfillmentStatus !== 'CANCELLED' &&
    (snapshot.paymentStatus === 'UNPAID' || snapshot.paymentStatus === 'PARTIALLY_PAID')
  );
}

/**
 * The payment record (M6-T06b) is offered on a sent order the hub has as paid or partly
 * paid and that is not completed: that is where a recorded payment can still be undone.
 */
function hasPaymentRecord(order: LocalOrder): boolean {
  const snapshot = order.snapshot;
  if (snapshot === undefined || snapshot.fulfillmentStatus === 'DRAFT') return false;
  // A completed order: its payments, and the refunds a manager recorded on them (M6-T06c).
  if (snapshot.fulfillmentStatus === 'COMPLETED')
    return ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(snapshot.paymentStatus);
  return snapshot.paymentStatus === 'PAID' || snapshot.paymentStatus === 'PARTIALLY_PAID';
}

/**
 * A card refund (M6-T09) is offered on an order the hub has as paid (whatever its
 * fulfillment: cancelled and completed orders are where most refunds land). The refund
 * sheet itself shows whether a card payment is there and how much is left.
 */
function refundable(order: LocalOrder): boolean {
  const snapshot = order.snapshot;
  return (
    snapshot !== undefined &&
    snapshot.fulfillmentStatus !== 'DRAFT' &&
    (snapshot.paymentStatus === 'PAID' || snapshot.paymentStatus === 'PARTIALLY_REFUNDED')
  );
}

/** An order Done has sent, whose Cash or Credit is still to be recorded. */
interface AfterSend {
  choice: Extract<FinishChoice, { method: 'CASH' | 'CREDIT' }>;
  /** The hub's total the cashier last confirmed on the sheet: the payment is for exactly that. */
  shownTotal: number | null;
  /** What the send did in the kitchen (fired, scheduled, or not fired). */
  kitchen: Kitchen;
  /** Made once the hub said what is due; sent again as it is after an unknown answer. */
  press: TenderPress | null;
  /** The press was sent and got no answer once: it may be recorded already. */
  uncertain: boolean;
  /** The hub said no (or the balance did not match): Record payment opens the pay sheet. */
  refused: boolean;
}

/** The hub's total and revision on screen: what the cashier is choosing a payment for. */
function confirmedOf(order: LocalOrder): { totalCents: number | null; revision: number | null } {
  return {
    totalCents:
      isConfirmed(order) && order.snapshot?.quote.ok === true
        ? order.snapshot.quote.totalCents
        : null,
    revision: order.snapshot?.revision ?? null,
  };
}

/** When a scheduled order is for, as the ticket shows it. */
function scheduledWhen(order: LocalOrder): string {
  const at = order.fulfillment.scheduledAt;
  if (at === undefined) return 'later';
  const timeZone = order.snapshot?.promise?.timeZone;
  return new Date(at).toLocaleString('en-US', {
    ...(timeZone === undefined ? {} : { timeZone }),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** What a send did in the kitchen. */
function kitchenOf(result: SendResult): Kitchen {
  if (result.fireError !== undefined)
    return { state: 'notFired', reason: describeError(result.fireError) };
  if (result.order.fulfillment.scheduledAt !== undefined)
    return { state: 'scheduled', at: scheduledWhen(result.order) };
  return { state: 'fired' };
}

/** The first words of a "payment not recorded" message, by what the send did. */
function sentWords(kitchen: Kitchen): string {
  return kitchen.state === 'fired'
    ? 'Sent to the kitchen'
    : kitchen.state === 'scheduled'
      ? `Scheduled for ${kitchen.at}`
      : 'Saved, but not in the kitchen yet';
}

const recordUnknown = (kitchen: Kitchen) =>
  `${sentWords(kitchen)}, but the payment is not recorded yet: the hub did not answer. Press Record payment: it sends the same record again and cannot record it twice.`;
const balanceUnknown = (kitchen: Kitchen) =>
  `${sentWords(kitchen)}, but the payment is not recorded yet: the hub did not say what is due. Press Record payment to ask again.`;

/** A hub refusal a manager can lift: the PIN sheet, then the same call again with the approval. */
interface PendingOverride {
  permission: Permission;
  what: string;
  /** The change the hub asked approval for. */
  challenge: string | undefined;
  retry: (overrideId: string) => void;
}

const CATEGORY_KEYS = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8'];

const CANCEL_REASONS = [
  'Customer changed their mind',
  'Entered by mistake',
  'Duplicate order',
  'Kitchen cannot make it',
] as const;

/**
 * The three-panel order screen (BLUEPRINT §13.3; M3-T07): categories on the
 * left, items in the middle, the live ticket on the right. Every change is an
 * event sent to the hub through the order client, which re-prices and returns
 * the snapshot shown here, or queues the change when the hub is away
 * (M3-T13); the terminal never computes a total (ADR-0004). An order that was
 * sent already (M3-T11) is edited the same way: each change is a new revision
 * on the hub, removing a line the kitchen has or cancelling asks a manager.
 */
export function OrderEntryScreen({
  order,
  menu,
  initialCategoryId,
  sp1 = false,
  builder,
  draftLine,
  onCancelBuilder,
  onFinishBuilder,
  client,
  buildPizza,
  customerAccess,
  callerReview,
  onCallerReviewed,
  canPayByCard = false,
  canRecordPayment = false,
  canRefundPayment = false,
  canSetSoldOut = false,
  onMenuChanged,
  cardsOffline = false,
  hubAway = false,
  hubAnswered,
  hubMoved,
  onOrderChanged,
  onSent,
  onDone,
  onDiscarded,
  askOrderType = false,
  onOrderTypeChosen,
}: OrderEntryScreenProps) {
  const toast = useToast();
  const [typeChosen, setTypeChosen] = useState(!askOrderType);
  const [finish, setFinish] = useState<FinishState | null>(null);
  /** The customer sheet in the Finish order step attached someone (it closes itself after). */
  const finishSelected = useRef(false);
  const chooseType = () => {
    setTypeChosen(true);
    onOrderTypeChosen?.();
  };
  // With the hub's own card reader on, "Pay by card" keeps that flow; otherwise the pay
  // buttons record Cash or Credit (the shop's setup, ADR-0014).
  const recordsPayments = canRecordPayment && !canPayByCard;
  const view = useMemo(() => menuView(menu, { onePizzaGroup: sp1 }), [menu, sp1]);
  const lines = useMemo(() => ticketLines(order, view), [order, view]);
  const specials = useMemo(() => ticketSpecials(order, view), [order, view]);
  /** When the Lunch specials sheet was opened: its tiles are judged at that moment. */
  const [lunchNow, setLunchNow] = useState(() => new Date());
  const [categoryId, setCategoryId] = useState<string | undefined>(
    view.categories.some((c) => c.id === initialCategoryId)
      ? initialCategoryId
      : view.categories[0]?.id,
  );
  const [sheet, setSheet] = useState<SheetState>(null);
  /**
   * "Discard the whole order?" opens on Keep order. The shared Button takes no ref, so the
   * sheet is handed one that looks the button up by its id when the sheet asks.
   */
  const keepOrderId = useId();
  const keepOrderFocus = useMemo(
    () => ({
      get current(): HTMLElement | null {
        return document.getElementById(keepOrderId);
      },
    }),
    [keepOrderId],
  );
  const [override, setOverride] = useState<PendingOverride | null>(null);
  /** A line change refused because a coupon would no longer fit: the offer to take it off. */
  const [conflict, setConflict] = useState<(CouponConflict & { what: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [building, setBuilding] = useState(false);
  /** The open builder was opened by the Pizza tab itself (not a line being edited). */
  const autoBuilt = useRef(false);
  /** The ticket line open in the builder for a change (wave 17), marked on the ticket. */
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  /**
   * Which builder opening is the current one. A builder replaced by another settles late;
   * only the current one may add a line or say the builder closed.
   */
  const buildSeq = useRef(0);
  /** The Finish & pay sheet (wave 17): null while it is closed. */
  const [payStage, setPayStage] = useState<FinishStage | null>(null);
  /** Done was pressed: one Done at a time, whatever was tapped or typed twice. */
  const finishing = useRef(false);
  /**
   * Sent by Done, its Cash or Credit still to be recorded: what was chosen, the total the
   * cashier saw, and the press once it is made (a retry sends that same press again).
   */
  const afterSend = useRef<AfterSend | null>(null);
  /** The order as Done's send left it (later: as the FIRE retry left it). */
  const sentRef = useRef<LocalOrder | null>(null);
  /**
   * "Back to the order" after a payment with no answer: the sheet as it was, reopened by
   * Pay so Record payment still sends that same press, until the order leaves the screen.
   */
  const parked = useRef<FinishStage | null>(null);
  /** Each change of the order under an open sheet clears the choice (a fresh sheet). */
  const [payEpoch, setPayEpoch] = useState(0);
  const tenders = useTenderPress();
  // Every "show the hub's order again" goes through one helper: a failed one marks the ticket.
  const orderRefresh = useOrderRefresh({ client, order, onOrderChanged, hubAnswered, hubMoved });
  const refresh = orderRefresh.refresh;
  /** The card sheet opened by Done saw the payment go through. */
  const cardPaid = useRef(false);
  const [quantity, setQuantity] = useState(1);
  const reviewedCall = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      !callerReview ||
      !customerAccess ||
      callerReview.orderId !== order.id ||
      reviewedCall.current === callerReview.nonce
    )
      return;
    reviewedCall.current = callerReview.nonce;
    setSheet({
      kind: 'customer',
      initialCustomerId: callerReview.customerId,
      initialPhone: callerReview.phone,
    });
    onCallerReviewed?.();
  }, [callerReview, customerAccess, order.id, onCallerReviewed]);
  const digits = useRef({ value: '', at: 0 });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const resetQuantity = () => {
    setQuantity(1);
    digits.current = { value: '', at: 0 };
  };

  const sent = order.snapshot !== undefined && order.snapshot.fulfillmentStatus !== 'DRAFT';
  const items = categoryId === undefined ? [] : view.itemsIn(categoryId);
  // SP-1: the Pizza tab is the builder itself (sizes, specialties, toppings).
  const pizzaTab = sp1 && items.length > 0 && items.every((item) => item.kind === 'PIZZA');
  const draft = useMemo(
    () =>
      draftLine === null || draftLine === undefined
        ? undefined
        : draftLineView(view, draftLine.line, draftLine.priced),
    [draftLine, view],
  );
  /**
   * Another menu group. A finished pizza goes on the ticket first, as SP-1 does when the
   * cashier moves on (owner photos, 2026-11-09); one still missing something stays open
   * until it is added or cancelled; an untouched builder simply closes.
   */
  const chooseCategory = (id: string) => {
    if (id === categoryId) return;
    // SP-1: the inline options belong to this group's item; another group closes them.
    if (sp1 && sheet?.kind === 'options') setSheet(null);
    if (building) {
      if (draft !== undefined) {
        if (onFinishBuilder?.() === true) {
          setBuilding(false);
          setCategoryId(id);
          return;
        }
        toast.show({
          kind: 'info',
          title: 'Finish this pizza first',
          message: 'Next adds it to the ticket; Cancel item clears it.',
          id: 'pos-pizza-open',
        });
        return;
      }
      onCancelBuilder?.();
      // Item taps work at once; the closed builder's promise settles a moment later.
      setBuilding(false);
    }
    setCategoryId(id);
  };

  /** Send events; on a stale revision reload the order; on a manager-only refusal ask for the PIN. */
  const apply = useCallback(
    async (events: OrderEditEvent[], what = 'change the order', overrideId?: string) => {
      const sessionAtStart = staffToken();
      setBusy(true);
      try {
        const result = await client.apply(order, events, overrideId);
        if (!mounted.current || staffToken() !== sessionAtStart) return false;
        // Clear busy before handing the new order up, so the fresh ticket never renders greyed out.
        setBusy(false);
        onOrderChanged(result.order);
        if (result.kind === 'conflict') {
          toast.show({
            kind: 'warning',
            title: 'This order changed on another terminal',
            message: 'The ticket was reloaded. Tap again to apply your change.',
          });
          return false;
        }
        if (result.kind === 'queued' && result.order.queued === 1) {
          toast.show({
            kind: 'warning',
            title: 'Hub not answering',
            message: 'Changes are saved on this terminal and sent when the hub is back.',
            id: 'pos-hub-away',
          });
        }
        return true;
      } catch (error) {
        if (error instanceof ApiError && error.code === 'ORDER_PAYMENT_ADJUSTMENT_REQUIRED') {
          if (!mounted.current) return false;
          // An open card payment or a payment already taken holds the price. Show the card
          // sheet in resume-only mode: it follows an open payment and never starts one.
          const card = canPayByCard && payable(order);
          toast.show({
            kind: 'warning',
            title: 'A payment holds this order’s price',
            message: card
              ? 'Finish or cancel an open card payment first, or ask a manager to change the order.'
              : 'A payment is open or already taken on this order. Ask a manager to change it.',
          });
          const revision = order.snapshot?.revision;
          if (card && revision !== undefined)
            setSheet({ kind: 'card', revision, resumeOnly: true });
          return false;
        }
        const permission = overridable(error);
        if (permission !== undefined) {
          setOverride({
            permission,
            what,
            challenge: approvalChallenge(error),
            retry: (id) => {
              void apply(events, what, id);
            },
          });
          return false;
        }
        const blocked = couponConflict(error, order, events, menu);
        if (blocked !== undefined && mounted.current) {
          setConflict({ ...blocked, what });
          return false;
        }
        toast.show({
          kind: 'error',
          title: 'Could not change the order',
          // A special the hub refused (outside its hours): its own words, said plainly.
          message:
            comboRefusal(error) ??
            (error instanceof OrderEventError ? error.message : describeError(error)),
        });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [client, order, onOrderChanged, toast, canPayByCard, menu],
  );

  const addLine = (line: CartLine) =>
    apply(
      [{ type: 'LineAdded', line: { ...line, lineId: line.lineId ?? newLineId() } }],
      'add an item',
    );

  const tapItem = async (item: MenuItem) => {
    if (busy || building || !item.available) return;
    if (item.kind === 'PIZZA') {
      if (buildPizza === undefined) {
        toast.show({
          kind: 'info',
          title: 'The pizza builder arrives next',
          message: 'Add sides and drinks for now.',
        });
        return;
      }
      const seq = ++buildSeq.current;
      setBuilding(true);
      try {
        const line = await buildPizza(item, undefined, quantity);
        // Replaced by a line being edited: this builder was cancelled, it adds nothing.
        if (line !== undefined && buildSeq.current === seq) await addLine(line);
      } finally {
        if (buildSeq.current === seq) {
          setBuilding(false);
          autoBuilt.current = false;
          resetQuantity();
        }
      }
      return;
    }
    if (view.groups(item).length > 0 || item.variants.length > 1) {
      setSheet({ kind: 'options', item, quantity });
      resetQuantity();
      return;
    }
    const variant = item.variants[0];
    if (variant === undefined) return;
    const added = await addLine({
      lineId: newLineId(),
      itemId: item.id,
      variantId: variant.id,
      quantity,
      modifiers: [],
    });
    if (added) resetQuantity();
  };

  // SP-1: on the Pizza tab a fresh builder is always open; after Done or Cancel the next
  // pizza starts at once (as SP-1's Next). A builder that keeps closing by itself (five
  // openings within a second, faster than any cashier) is not reopened until the tab changes.
  const autoOpen = useRef<{ blockedFor: string; opened: number[] }>({ blockedFor: '', opened: [] });
  useEffect(() => {
    // Drafts only: a sent order opened for a fix or a payment does not start a pizza.
    if (!pizzaTab || sent || buildPizza === undefined || building || busy || sheet !== null) return;
    if (categoryId === undefined || autoOpen.current.blockedFor === categoryId) return;
    const first = items.find((item) => item.available);
    if (first === undefined) return;
    const now = Date.now();
    const recent = autoOpen.current.opened.filter((at) => now - at < 1000);
    if (recent.length >= 5) {
      autoOpen.current.blockedFor = categoryId;
      return;
    }
    autoOpen.current.opened = [...recent, now];
    autoBuilt.current = true;
    void tapItem(first);
  });
  useEffect(() => {
    autoOpen.current.blockedFor = '';
  }, [categoryId]);
  // The builder lives on the Pizza tab. Checked after every render, not from a tap's view
  // of the screen (a tab tapped as the builder opened could miss it): an untouched builder
  // the tab opened itself closes; a pizza in progress or a line being edited brings the
  // Pizza tab back.
  const pizzaCategoryId = sp1
    ? view.categories.find((c) => view.itemsIn(c.id).every((item) => item.kind === 'PIZZA'))?.id
    : undefined;
  useEffect(() => {
    if (!building || !sp1 || pizzaTab) return;
    if (autoBuilt.current && draft === undefined) {
      onCancelBuilder?.();
      setBuilding(false);
      return;
    }
    if (pizzaCategoryId !== undefined) setCategoryId(pizzaCategoryId);
  });

  const cartLineOf = (lineId: string): CartLine | undefined =>
    order.cart.lines.find((l) => l.lineId === lineId);

  /** Take a line off: the hub decides whether a manager must approve (sent orders). */
  const removeLine = (lineId: string, name: string) => {
    void apply(
      [
        {
          type: 'LineVoided',
          lineId,
          reason: sent ? 'removed after sending' : 'removed before sending',
        },
      ],
      `remove ${name}`,
    );
  };
  /**
   * The bin on a ticket line (owner, 2026-11-14): that one line off, as Remove in the builder,
   * the item tiles or the line sheet does. Tiles or a sheet open for that line close with it.
   */
  const removeFromTicket = (lineId: string, name: string) => {
    if (busy) return;
    // A line of a special never goes by itself: the special does (it has no bin of its own).
    const tag = cartLineOf(lineId)?.combo;
    if (tag !== undefined) {
      removeSpecial(specialKey(tag));
      return;
    }
    if ((sheet?.kind === 'options' || sheet?.kind === 'line') && sheet.lineId === lineId)
      setSheet(null);
    removeLine(lineId, name);
  };
  /**
   * The bin on a special (wave 21): every line of it off, in one change, so the hub never
   * sees half a special. On a sent order the hub decides who may, as for any line.
   */
  const removeSpecial = (key: string) => {
    if (busy) return;
    const events = removeSpecialEvents(order, key, sent);
    if (events.length === 0) return;
    const name = specials.find((s) => s.key === key)?.name ?? 'the special';
    const open =
      sheet?.kind === 'options' || sheet?.kind === 'line'
        ? sheet.lineId
        : sheet?.kind === 'lunch'
          ? sheet.flow?.editLineId
          : undefined;
    if (open !== undefined && events.some((e) => e.type === 'LineVoided' && e.lineId === open))
      setSheet(null);
    void apply(events, `remove ${name}`);
  };
  /**
   * The bin on the pizza being built: a new pizza is cancelled (the builder's Cancel item);
   * a line open in the builder for a change is taken off, as the builder's Remove does
   * (closed as cancelled first, so it is never both changed and removed). Never the order.
   */
  const removeDraft = () => {
    if (busy) return;
    const lineId = editingLineId;
    onCancelBuilder?.();
    if (lineId === null) return;
    const name = lines.find((l) => l.lineId === lineId)?.name ?? draft?.name ?? 'the item';
    removeLine(lineId, name);
  };
  /** The builder answers later: it acts on the order as it is then, not as it was opened. */
  const latest = useRef({ apply, removeLine, removeSpecial });
  latest.current = { apply, removeLine, removeSpecial };

  /**
   * Owner, 2026-11-13: a pizza tapped on the ticket goes back to its ingredient tiles in the
   * centre, the builder seeded with the line. Saving changes that same line; Cancel leaves
   * it; Remove takes it off. An open builder (the Pizza tab's fresh one, or another line's)
   * is cancelled first; a new pizza still being built is never thrown away by a tap here.
   */
  const editPizzaLine = (lineId: string, item: MenuItem, cartLine: CartLine, name: string) => {
    if (buildPizza === undefined || busy || editingLineId === lineId) return;
    if (building) {
      if (editingLineId === null && draft !== undefined) {
        toast.show({
          kind: 'info',
          title: 'Finish this pizza first',
          message: 'Next adds it to the ticket; Cancel item clears it.',
          id: 'pos-pizza-open',
        });
        return;
      }
      onCancelBuilder?.();
    }
    const seq = ++buildSeq.current;
    autoBuilt.current = false;
    setSheet(null);
    setBuilding(true);
    setEditingLineId(lineId);
    void buildPizza(item, cartLine, cartLine.quantity, {
      onRemove: () => {
        if (buildSeq.current === seq) latest.current.removeLine(lineId, name);
      },
    })
      .then((edited) => {
        if (edited !== undefined && buildSeq.current === seq) {
          void latest.current.apply(
            [{ type: 'LineChanged', lineId, line: { ...edited, lineId } }],
            `change ${name}`,
          );
        }
      })
      .finally(() => {
        if (buildSeq.current !== seq) return;
        setBuilding(false);
        setEditingLineId(null);
      });
  };

  /**
   * Owner, 2026-11-13: any other line with choices goes back to the same tiles it was rung up
   * on, seeded with the line. An open builder is cancelled first (its late answer is no longer
   * the current one); a new pizza still being built is kept, as for a pizza line.
   */
  const editItemLine = (lineId: string, item: MenuItem, cartLine: CartLine) => {
    if (busy || (sheet?.kind === 'options' && sheet.lineId === lineId)) return;
    if (building) {
      if (editingLineId === null && draft !== undefined) {
        toast.show({
          kind: 'info',
          title: 'Finish this pizza first',
          message: 'Next adds it to the ticket; Cancel item clears it.',
          id: 'pos-pizza-open',
        });
        return;
      }
      onCancelBuilder?.();
      buildSeq.current += 1;
      autoBuilt.current = false;
      setBuilding(false);
      setEditingLineId(null);
    }
    // SP-1: the tiles show under the item's own group.
    if (sp1) setCategoryId(item.categoryId);
    setSheet({ kind: 'options', item, quantity: cartLine.quantity, lineId });
  };
  /** The sheet as last rendered: a replaced options panel's late answer changes nothing. */
  const latestSheet = useRef(sheet);
  latestSheet.current = sheet;
  /** What the item tiles do: add a new line, or change or remove the line they were opened for. */
  const optionsActions = (open: Extract<SheetState, { kind: 'options' }>) => {
    const lineId = open.lineId;
    const name = lines.find((l) => l.lineId === lineId)?.name ?? open.item.name;
    const current = () => latestSheet.current === open;
    return {
      initial: lineId === undefined ? undefined : cartLineOf(lineId),
      onAdd: (line: CartLine) => {
        if (!current()) return;
        setSheet(null);
        if (lineId === undefined) void addLine(line);
        else
          void apply(
            [{ type: 'LineChanged', lineId, line: { ...line, lineId } }],
            `change ${name}`,
          );
      },
      onRemove:
        lineId === undefined
          ? undefined
          : () => {
              if (!current()) return;
              setSheet(null);
              removeLine(lineId, name);
            },
      onClose: () => {
        if (current()) setSheet(null);
      },
    };
  };

  /** A tap on a ticket line: a pizza opens its builder, one with choices its tiles, else the line sheet. */
  const openLine = (lineId: string) => {
    const cartLine = cartLineOf(lineId);
    // A line of a special reopens its slot (the pizza's toppings, the soda's flavour).
    if (cartLine?.combo !== undefined) {
      editSpecialLine(lineId, cartLine);
      return;
    }
    const item = cartLine === undefined ? undefined : view.item(cartLine.itemId);
    if (
      buildPizza !== undefined &&
      cartLine !== undefined &&
      item !== undefined &&
      (item.kind === 'PIZZA' || cartLine.sections !== undefined)
    ) {
      const name = lines.find((l) => l.lineId === lineId)?.name ?? item.name;
      editPizzaLine(lineId, item, cartLine, name);
      return;
    }
    if (
      cartLine !== undefined &&
      item !== undefined &&
      item.kind !== 'PIZZA' &&
      cartLine.sections === undefined &&
      (view.groups(item).length > 0 || item.variants.length > 1) &&
      // SP-1 shows the tiles under the item's group: an item no group shows keeps the sheet.
      (!sp1 || view.categories.some((c) => c.id === item.categoryId))
    ) {
      editItemLine(lineId, item, cartLine);
      return;
    }
    setSheet({ kind: 'line', lineId });
  };

  // ---- Lunch specials (owner, 2026-11-14: "then there should be a button for lunch specials")

  const lunchChannel = order.snapshot?.channel ?? 'COUNTER';
  const lunchOffered = offeredSpecials(menu, lunchChannel).length > 0;
  const lunchTimeZone = order.snapshot?.promise?.timeZone ?? 'America/Los_Angeles';
  /**
   * The hub's rule (wave 21, `comboWindowAt`): an order for later at its scheduled time;
   * otherwise its start time while it is the same business date (a ticket begun at 3:58
   * still takes one at 4:30, not the next evening); otherwise the clock now.
   */
  const lunchAt = new Date(
    comboWindowAt({
      now: lunchNow,
      startedAt: order.snapshot?.createdAt,
      scheduledAt: order.fulfillment.scheduledAt,
      timeZone: lunchTimeZone,
    }),
  );

  /**
   * An open builder steps aside for the specials, as for a tap on a ticket line; a new pizza
   * still being built is kept (it would be lost), so the cashier finishes or cancels it first.
   */
  const setBuilderAside = (): boolean => {
    if (!building) return true;
    if (editingLineId === null && draft !== undefined) {
      toast.show({
        kind: 'info',
        title: 'Finish this pizza first',
        message: 'Next adds it to the ticket; Cancel item clears it.',
        id: 'pos-pizza-open',
      });
      return false;
    }
    onCancelBuilder?.();
    buildSeq.current += 1;
    autoBuilt.current = false;
    setBuilding(false);
    setEditingLineId(null);
    return true;
  };

  const openLunch = () => {
    if (busy || !setBuilderAside()) return;
    setLunchNow(new Date());
    setSheet({ kind: 'lunch' });
  };

  /** The special is answered: all its lines on in one change, or the changed line saved. */
  const finishLunch = (flow: LunchFlow) => {
    setSheet(null);
    const name = comboOf(menu, flow)?.name ?? 'the special';
    if (flow.editLineId !== undefined) {
      const line = flow.lines[0];
      if (line === undefined) return;
      void latest.current.apply(
        [
          {
            type: 'LineChanged',
            lineId: flow.editLineId,
            line: { ...line, lineId: flow.editLineId },
          },
        ],
        `change ${name}`,
      );
      return;
    }
    void latest.current.apply(
      flow.lines.map((line) => ({
        type: 'LineAdded' as const,
        line: { ...line, lineId: line.lineId ?? newLineId() },
      })),
      `add ${name}`,
    );
  };

  /** Where a special goes next: a question on the sheet, the pizza builder, or the order. */
  const lunchGo = (flow: LunchFlow) => {
    if (flow.editLineId !== undefined && flow.lines.length > 0) {
      finishLunch(flow);
      return;
    }
    const step = lunchStep(menu, view, flow);
    switch (step.kind) {
      case 'gone':
        setSheet(null);
        toast.show({
          kind: 'warning',
          title: 'This special is not on the menu now',
          message: 'Nothing was added. Ask a manager to check the menu.',
        });
        return;
      case 'done':
        finishLunch(flow);
        return;
      case 'plain': {
        const line = plainLine(step.item, flow.editLineId ?? newLineId());
        if (line === undefined) setSheet(null);
        else lunchGo(answered(menu, flow, line));
        return;
      }
      case 'pizza':
        lunchPizza(flow, step);
        return;
      default:
        setSheet({ kind: 'lunch', flow });
    }
  };
  const latestLunch = useRef(lunchGo);
  latestLunch.current = lunchGo;

  /**
   * The special's pizza in the pizza builder beside the ticket, offering only the slot's
   * sizes (the Personal). A pizza that does not fit (a specialty) is asked again; Cancel in
   * the builder drops the whole unfinished special. Changing it on the ticket: Remove there
   * takes the whole special off.
   */
  const lunchPizza = (
    flow: LunchFlow,
    step: Extract<ReturnType<typeof lunchStep>, { kind: 'pizza' }>,
  ) => {
    const combo = comboOf(menu, flow);
    const item = forSlot(step.item, step.slot);
    const variant = item.variants[0];
    if (buildPizza === undefined || combo === undefined || variant === undefined) {
      setSheet(null);
      toast.show({
        kind: 'info',
        title: 'The pizza builder is not available',
        message: 'Nothing was added.',
      });
      return;
    }
    const editing = flow.editLineId === undefined ? undefined : cartLineOf(flow.editLineId);
    const seed: CartLine = editing ?? {
      itemId: item.id,
      variantId: variant.id,
      quantity: 1,
      modifiers: [],
    };
    const seq = ++buildSeq.current;
    autoBuilt.current = false;
    setSheet({ kind: 'lunch', flow: { ...flow, building: true } });
    setBuilding(true);
    if (flow.editLineId !== undefined) setEditingLineId(flow.editLineId);
    const key = specialKey(flow);
    void buildPizza(
      item,
      seed,
      1,
      editing === undefined
        ? undefined
        : {
            onRemove: () => {
              if (buildSeq.current === seq) latest.current.removeSpecial(key);
            },
          },
      { sizeKeys: step.slot.sizeKeys ?? item.variants.map((v) => v.sizeKey) },
    )
      .then((line) => {
        if (buildSeq.current !== seq) return;
        if (line === undefined) {
          setSheet((current) => (current?.kind === 'lunch' ? null : current));
          return;
        }
        if (!fitsSlot(menu, step.slot, line)) {
          toast.show({
            kind: 'warning',
            title: 'Not the special’s pizza',
            message: `${combo.name} takes a ${step.slot.name.toLowerCase()}, build your own.`,
            id: 'pos-lunch-pizza',
          });
          latestLunch.current(flow);
          return;
        }
        latestLunch.current(
          answered(menu, flow, { ...line, lineId: flow.editLineId ?? line.lineId ?? newLineId() }),
        );
      })
      .finally(() => {
        if (buildSeq.current !== seq) return;
        setBuilding(false);
        setEditingLineId(null);
      });
  };

  /** A tap on a line of a special: its slot again, seeded with the line. */
  const editSpecialLine = (lineId: string, cartLine: CartLine) => {
    const tag = cartLine.combo;
    const combo = tag === undefined ? undefined : comboOf(menu, tag);
    const slot = combo?.slots.findIndex((s) => s.id === tag?.slotId) ?? -1;
    if (busy || tag === undefined || combo === undefined || slot < 0) return;
    if (sheet?.kind === 'lunch' && sheet.flow?.editLineId === lineId) return;
    if (editingLineId === lineId || !setBuilderAside()) return;
    const item = view.item(cartLine.itemId);
    const asks =
      item !== undefined &&
      (item.kind === 'PIZZA' || view.groups(item).length > 0 || item.variants.length > 1);
    lunchGo({
      comboId: tag.comboId,
      instance: tag.instance,
      slot,
      lines: [],
      editLineId: lineId,
      // An item with choices opens on them; one without (a fountain soda) on the slot's items.
      ...(asks ? { itemId: cartLine.itemId } : {}),
    });
  };

  /**
   * Send to the kitchen: submit, then FIRE (when the hub queues the kitchen tickets);
   * scheduled orders skip FIRE; both calls queue when the hub is away. Says how it went and
   * hands back the result, or undefined when nothing was sent (the order stays as it was).
   */
  const send = async (): Promise<SendResult | undefined> => {
    if (busy || sent || lines.length === 0 || order.snapshot?.quote.ok === false) return undefined;
    setBusy(true);
    try {
      const result = await client.send(order);
      if (result.fireError !== undefined) {
        toast.show({
          kind: 'warning',
          title: 'Accepted, but not fired to the kitchen',
          message: describeError(result.fireError),
        });
      }
      if (result.queued) {
        toast.show({
          kind: 'warning',
          title: 'Saved on this terminal, not yet sent to the kitchen',
          message: 'The hub is not answering. The order goes out the moment it is back.',
        });
      } else if (result.fireError === undefined) {
        // Worded by what happened: in the kitchen now, or scheduled for later.
        const number = `Order #${String(result.order.snapshot?.displayNumber ?? '—')}`;
        const kitchen = kitchenOf(result);
        toast.show({
          kind: 'success',
          title:
            kitchen.state === 'scheduled'
              ? `${number} scheduled for ${kitchen.at}; the kitchen gets it then`
              : `${number} sent to the kitchen`,
        });
      }
      return result;
    } catch (error) {
      setBusy(false);
      // The hub wants a customer with a phone (Q-67): ask for one, then Finish & pay again.
      if (
        error instanceof ApiError &&
        CUSTOMER_REFUSALS.has(error.code) &&
        customerAccess !== undefined &&
        mounted.current
      ) {
        toast.show({ kind: 'warning', title: 'Add the customer', message: describeError(error) });
        finishSelected.current = false;
        setPayStage(null);
        setFinish({ step: 'customer', deliveryReviewed: false, customerAsked: false });
        return undefined;
      }
      toast.show({
        kind: 'error',
        title: 'Could not send the order',
        message: describeError(error),
      });
      return undefined;
    }
  };

  /** Back to the next order, as a plain send always did. */
  const leaveSent = (sentOrder: LocalOrder, queued: boolean) => {
    afterSend.current = null;
    parked.current = null;
    sentRef.current = null;
    setPayStage(null);
    onSent(sentOrder, queued);
  };

  /** Sent, and something to read or do on the sheet; or nothing: on to the next order. */
  const showResult = (sentOrder: LocalOrder, result: Extract<FinishStage, { kind: 'result' }>) => {
    afterSend.current = null;
    parked.current = null;
    if (resultGoesOn(result) && !(result.paid === 'CASH' && result.changeCents > 0)) {
      leaveSent(sentOrder, false);
      return;
    }
    setPayStage(result);
  };

  /**
   * Record the Cash or Credit chosen at Finish & pay, for an order Done has sent. The
   * balance and revision come from the hub (as on the pay sheet); the payment is recorded
   * only for exactly the total the cashier saw. After an unknown answer the same press goes
   * again (same key, same record), so it can never be recorded twice; the order is never
   * sent again from here.
   */
  const recordAfterSend = async () => {
    const pending = afterSend.current;
    if (pending === null || tenders.sending()) return;
    setPayStage({ kind: 'working' });
    let press = pending.press;
    if (press === null) {
      let due: number;
      let revision: number;
      try {
        const list = await getOrderTenders(order.id);
        const read = list as Partial<typeof list>;
        if (
          !Number.isSafeInteger(read.dueCents) ||
          !Number.isSafeInteger(read.orderRevision) ||
          list.dueCents < 0 ||
          list.orderRevision <= 0
        )
          throw new Error('no balance');
        due = list.dueCents;
        revision = list.orderRevision;
      } catch {
        if (mounted.current)
          setPayStage({
            kind: 'unrecorded',
            message: balanceUnknown(pending.kitchen),
            kitchen: pending.kitchen,
            canRecord: true,
          });
        return;
      }
      if (!mounted.current || afterSend.current !== pending) return;
      const { choice, shownTotal } = pending;
      // Only for exactly the total the cashier last confirmed (and charged on the terminal).
      if (shownTotal === null || due !== shownTotal) {
        pending.refused = true;
        setPayStage({
          kind: 'unrecorded',
          message: `${sentWords(pending.kitchen)}. The payment is not recorded: the hub says ${money(due)} is due, not the ${shownTotal === null ? 'total' : money(shownTotal)} shown. Press Record payment to see what is due.`,
          kitchen: pending.kitchen,
          canRecord: true,
        });
        return;
      }
      press = newTenderPress(
        choice.method === 'CASH'
          ? {
              orderId: order.id,
              expectedRevision: revision,
              tender: 'CASH',
              amountCents: due,
              tenderedCents: choice.tenderedCents,
              dueCents: due,
            }
          : {
              orderId: order.id,
              expectedRevision: revision,
              tender: 'CREDIT',
              amountCents: choice.amountCents,
              dueCents: due,
            },
      );
      pending.press = press;
    }
    const outcome = await tenders.record(press);
    if (outcome.kind === 'busy' || !mounted.current || afterSend.current !== pending) return;
    const sentOrder = sentRef.current ?? order;
    if (outcome.kind === 'recorded') {
      const saved = outcome.saved;
      const remaining = (saved as Partial<typeof saved>).remainingCents ?? 0;
      // Part of it on the card: the order stays here, sent, with Pay for the rest.
      if (remaining > 0) void refresh(sentOrder);
      showResult(sentOrder, {
        kind: 'result',
        paid: saved.tender,
        changeCents: saved.tender === 'CASH' ? saved.changeCents : 0,
        remainingCents: remaining,
        kitchen: pending.kitchen,
      });
      return;
    }
    if (outcome.kind === 'refused') {
      pending.press = null;
      pending.refused = true;
      const closed = outcome.error.code === 'TENDER_ORDER_UNAVAILABLE';
      setPayStage({
        kind: 'unrecorded',
        // Already paid or closed: nothing to record, so no Record payment either.
        message: `${sentWords(pending.kitchen)}. The payment is not recorded: ${refusalText(outcome.error)}${closed ? '' : ' Press Record payment to see what is due.'}`,
        kitchen: pending.kitchen,
        canRecord: !closed,
      });
      return;
    }
    if (outcome.kind === 'denied' && !pending.uncertain) {
      // Signed out or not allowed: this press recorded nothing. Pay (with the hub's
      // balance) records it once someone who may is signed in.
      pending.press = null;
      pending.refused = true;
      setPayStage({
        kind: 'unrecorded',
        message: `${sentWords(pending.kitchen)}. ${deniedText(outcome.error)}`,
        kitchen: pending.kitchen,
        canRecord: false,
      });
      return;
    }
    // No answer (or a sign-in that ended after a press with no answer): the record may
    // exist. Only this same press can go again.
    pending.uncertain = true;
    setPayStage({
      kind: 'unrecorded',
      message:
        outcome.kind === 'denied'
          ? `${deniedText(outcome.error)} ${recordUnknown(pending.kitchen)}`
          : recordUnknown(pending.kitchen),
      kitchen: pending.kitchen,
      canRecord: true,
    });
  };

  /**
   * Done on Finish & pay: send the order (submit and FIRE, so the kitchen tickets print
   * now), then record Cash or Credit, or open the card reader; On hold sends it unpaid.
   */
  const finishAndPay = async (choice: FinishChoice) => {
    if (finishing.current || payStage?.kind !== 'choosing') return;
    // The order changed under the sheet since the cashier chose: clear it and ask again.
    const now = confirmedOf(order);
    if (
      now.totalCents !== payStage.confirmed.totalCents ||
      now.revision !== payStage.confirmed.revision
    ) {
      orderChangedUnderSheet();
      return;
    }
    finishing.current = true;
    const shownTotal = payStage.confirmed.totalCents;
    const sessionAtStart = staffToken();
    setPayStage({ kind: 'working' });
    try {
      const result = await send();
      if (result === undefined) {
        // Nothing was sent: back to the order exactly as it was (or on to the customer).
        if (mounted.current) setPayStage(null);
        return;
      }
      const here = mounted.current && staffToken() === sessionAtStart;
      if (!here) {
        if (choice.method !== 'HOLD')
          toast.show({
            kind: 'warning',
            title: 'Payment NOT recorded',
            message:
              'Someone else is signed in on this terminal now. Record the payment from Orders (F9).',
          });
        leaveSent(result.order, result.queued);
        return;
      }
      const kitchen = kitchenOf(result);
      sentRef.current = result.order;
      if (kitchen.state === 'notFired' && !result.queued) {
        // Saved but not in the kitchen: the screen shows it as sent, the sheet says so.
        setBusy(false);
        onOrderChanged(result.order);
      }
      if (choice.method === 'HOLD') {
        if (kitchen.state === 'notFired' && !result.queued)
          showResult(result.order, {
            kind: 'result',
            paid: null,
            changeCents: 0,
            remainingCents: 0,
            kitchen,
          });
        else leaveSent(result.order, result.queued);
        return;
      }
      const revision = result.order.snapshot?.revision;
      const status = result.order.snapshot?.paymentStatus;
      const nothingDue = status === 'PAID' || status === 'COMPED';
      if (choice.method === 'CARD') {
        if (
          !result.queued &&
          result.fireError === undefined &&
          payable(result.order) &&
          revision !== undefined
        ) {
          // Fired to the kitchen and still owed: take the card now.
          setBusy(false);
          onOrderChanged(result.order);
          setPayStage(null);
          cardPaid.current = false;
          setSheet({ kind: 'card', revision, afterFinish: true });
          return;
        }
        toast.show({
          kind: 'warning',
          title: 'Card payment not started',
          message: result.queued
            ? 'Take cash, or open the order and pay by card once its changes reach the hub.'
            : nothingDue
              ? 'Nothing is left to pay on this order.'
              : 'Open the order from Orders (F9) to take the card payment.',
        });
        if (kitchen.state === 'notFired' && !result.queued)
          showResult(result.order, {
            kind: 'result',
            paid: null,
            changeCents: 0,
            remainingCents: 0,
            kitchen,
          });
        else leaveSent(result.order, result.queued);
        return;
      }
      if (result.queued || !payable(result.order) || revision === undefined) {
        // The hub does not have the order yet (or nothing is owed): as the pay sheet does,
        // nothing is recorded; the payment is recorded from Orders once the hub has it.
        toast.show({
          kind: 'warning',
          title: 'Payment not recorded yet',
          message: result.queued
            ? 'Take the payment. Record it from Orders (F9) once the order has reached the hub.'
            : nothingDue
              ? 'Nothing is left to pay on this order.'
              : 'Open the order from Orders (F9) to record the payment.',
        });
        if (kitchen.state === 'notFired' && !result.queued)
          showResult(result.order, {
            kind: 'result',
            paid: null,
            changeCents: 0,
            remainingCents: 0,
            kitchen,
          });
        else leaveSent(result.order, result.queued);
        return;
      }
      // Sent: the screen shows it as sent from here, whatever the payment does. A FIRE that
      // failed does not stop the payment (the customer has paid); the sheet then stays up
      // saying the kitchen does not have the order, with Send to kitchen again.
      setBusy(false);
      onOrderChanged(result.order);
      afterSend.current = {
        choice,
        shownTotal,
        kitchen,
        press: null,
        uncertain: false,
        refused: false,
      };
      await recordAfterSend();
    } finally {
      finishing.current = false;
    }
  };

  /** Record payment, after the send: the same press again, or the pay sheet after a refusal. */
  const recordAgain = () => {
    const pending = afterSend.current;
    if (pending === null) return;
    if (!pending.refused) {
      void recordAfterSend();
      return;
    }
    warnNotFired(payStage);
    afterSend.current = null;
    parked.current = null;
    setPayStage(null);
    const revision = order.snapshot?.revision;
    if (revision !== undefined) setSheet({ kind: 'pay', revision });
  };

  /** Leaving a sheet that says the kitchen does not have the order: say it once more. */
  const warnNotFired = (stage: FinishStage | null) => {
    if (
      stage !== null &&
      (stage.kind === 'result' || stage.kind === 'unrecorded') &&
      stage.kitchen.state === 'notFired'
    )
      toast.show({
        kind: 'warning',
        title: 'The kitchen does not have this order yet',
        message: 'Send it from Orders (F9) with Fire to kitchen.',
      });
  };

  /**
   * X, Escape, the backdrop on Finish & pay. Before Done the order is exactly as it was.
   * After a final result it goes on to the next order, as Next order does.
   */
  const closeFinishPay = () => {
    if (payStage === null || payStage.kind === 'working') return;
    if (payStage.kind === 'result' && payStage.firing === true) return;
    if (resultGoesOn(payStage)) {
      leaveSent(sentRef.current ?? order, false);
      return;
    }
    const after = payStage.kind !== 'choosing';
    warnNotFired(payStage);
    // A payment with no answer keeps its press: Pay reopens this sheet to send it again.
    const pending = afterSend.current;
    if (payStage.kind === 'unrecorded' && pending !== null && !pending.refused)
      parked.current = payStage;
    else {
      afterSend.current = null;
      parked.current = null;
    }
    setPayStage(null);
    // Sent already: show the hub's order (a payment may have been recorded meanwhile).
    if (after) void refresh(order);
  };

  /** Accepted but not fired: FIRE again, and only FIRE (never the submit, never a payment). */
  const sendToKitchenAgain = async () => {
    const stage = payStage;
    if (
      stage === null ||
      (stage.kind !== 'result' && stage.kind !== 'unrecorded') ||
      stage.kitchen.state !== 'notFired' ||
      stage.firing === true
    )
      return;
    const update = (change: Partial<{ firing: boolean; fireProblem: string; fired: boolean }>) => {
      setPayStage((current) => {
        if (current === null || (current.kind !== 'result' && current.kind !== 'unrecorded'))
          return current;
        const { fireProblem: _old, ...rest } = current;
        return {
          ...rest,
          firing: change.firing ?? false,
          ...(change.fireProblem === undefined ? {} : { fireProblem: change.fireProblem }),
          ...(change.fired === true ? { kitchen: { state: 'fired' } as const } : {}),
        };
      });
    };
    update({ firing: true });
    try {
      const latest = await client.reload(sentRef.current ?? order);
      const revision = latest.snapshot?.revision;
      if (revision === undefined) throw new Error('The hub did not send the order.');
      const fired = localFromSnapshot(await fireOrder(order.id, revision), latest);
      if (!mounted.current) return;
      sentRef.current = fired;
      onOrderChanged(fired);
      if (afterSend.current !== null) afterSend.current.kitchen = { state: 'fired' };
      update({ fired: true });
      toast.show({
        kind: 'success',
        title: `Order #${String(fired.snapshot?.displayNumber ?? '—')} sent to the kitchen`,
      });
    } catch (error) {
      if (mounted.current) update({ fireProblem: describeError(error) });
    }
  };

  /** The order changed under an open sheet: clear the choice and show the new order. */
  const orderChangedUnderSheet = () => {
    setPayEpoch((n) => n + 1);
    setPayStage({ kind: 'choosing', confirmed: confirmedOf(order), changed: true });
  };
  // Another terminal, the live feed or the outbox replaced the order while the cashier was
  // choosing: the chosen method and amount were for another total.
  const shownNow = confirmedOf(order);
  useEffect(() => {
    if (payStage?.kind !== 'choosing') return;
    if (
      shownNow.totalCents !== payStage.confirmed.totalCents ||
      shownNow.revision !== payStage.confirmed.revision
    )
      orderChangedUnderSheet();
  });

  const canSend = !busy && !sent && lines.length > 0 && order.snapshot?.quote.ok !== false;
  /**
   * A delivery draft the hub cannot price yet (no address, or one the shop does not go to)
   * still opens Finish order: its delivery step is where the address is picked, or the order
   * is changed to pickup or dine-in (owner, 2026-11-14: he was stuck on a greyed button).
   * Nothing can be sent from there until the hub prices the order.
   */
  const deliveryStuck =
    !busy &&
    !sent &&
    lines.length > 0 &&
    customerAccess !== undefined &&
    order.fulfillment.type === 'DELIVERY' &&
    order.snapshot?.quote.ok === false;
  const canFinish = canSend || deliveryStuck;
  /**
   * Finish & pay (wave 17; Q-67): first the Finish order step asks what is missing (the
   * type, then the customer or the delivery details); then the Finish & pay sheet opens.
   * Nothing is sent before its Done.
   */
  const requestFinish = () => {
    if (!canFinish || finish !== null || payStage !== null) return;
    // A payment taken against an old balance is the one mistake this mark exists to stop.
    if (orderRefresh.stale) {
      toast.show({
        kind: 'warning',
        title: 'Refresh the ticket first',
        message: refreshBeforePaying('Finish & pay'),
        id: 'pos-ticket-stale',
      });
      return;
    }
    setFinish({ step: 'next', deliveryReviewed: false, customerAsked: false });
  };
  // Worked out after each render, so the step sees the order the hub just answered with.
  useEffect(() => {
    if (finish?.step !== 'next' || busy) return;
    if (sent) {
      setFinish(null);
      return;
    }
    const step = nextFinishStep(order, { typeChosen, ...finish });
    // Without customer access the sheets cannot open: the hub decides, and says why.
    if (step === 'go' || ((step === 'customer' || step === 'delivery') && !customerAccess)) {
      // Everything it needs is asked: the order and how it is paid. Nothing is sent yet.
      setFinish(null);
      setPayStage({ kind: 'choosing', confirmed: confirmedOf(order) });
      return;
    }
    if (step === 'customer') finishSelected.current = false;
    setFinish({ ...finish, step });
  });
  const finishGoesOn = () => {
    setFinish((current) => (current === null ? null : { ...current, step: 'next' }));
  };
  const finishStops = () => {
    setFinish(null);
  };
  /** Set the type as chosen at Finish order; the rest of the fulfillment (the note) stays. */
  const setType = async (next: Pick<Fulfillment, 'type' | 'tableNumber' | 'scheduledAt'>) => {
    const {
      deliveryZoneId: _zone,
      tableNumber: _table,
      scheduledAt: _at,
      ...rest
    } = order.fulfillment;
    const fulfillment: Fulfillment = { ...rest, ...next };
    const same =
      order.fulfillment.type === fulfillment.type &&
      order.fulfillment.tableNumber === fulfillment.tableNumber &&
      order.fulfillment.scheduledAt === fulfillment.scheduledAt &&
      order.fulfillment.deliveryZoneId === undefined;
    const accepted =
      same || (await apply([{ type: 'FulfillmentSet', fulfillment }], 'set the order type'));
    if (!accepted) {
      finishStops();
      return;
    }
    chooseType();
    finishGoesOn();
  };
  const chooseAtFinish = (choice: OrderTypeChoice) => {
    if (busy) return;
    switch (choice) {
      case 'pickup':
        void setType({ type: 'PICKUP' });
        break;
      case 'delivery':
        void setType({ type: 'DELIVERY' });
        break;
      case 'dineIn':
        setFinish((current) => (current === null ? null : { ...current, step: 'table' }));
        break;
      case 'future':
        setFinish((current) => (current === null ? null : { ...current, step: 'schedule' }));
        break;
    }
  };
  const sendWords = 'Finish & pay';

  /** Discard a draft, or cancel a sent order with a reason (a manager approves past DRAFT, Q-07). */
  const cancel = async (reason: string, overrideId?: string) => {
    setBusy(true);
    try {
      await client.discard(order, reason, overrideId);
      // Cancelled with money taken: offer the card refund before leaving the order.
      if (sent && canPayByCard && refundable(order)) {
        setBusy(false);
        setSheet({ kind: 'refund', reason: 'ORDER_CANCELLED', afterCancel: true });
        return;
      }
      onDiscarded();
    } catch (error) {
      setBusy(false);
      const permission = overridable(error);
      if (permission !== undefined) {
        setOverride({
          permission,
          what: `cancel order #${String(order.snapshot?.displayNumber ?? '—')}: ${reason}`,
          challenge: approvalChallenge(error),
          retry: (id) => {
            void cancel(reason, id);
          },
        });
        return;
      }
      toast.show({
        kind: 'error',
        title: sent ? 'Could not cancel the order' : 'Could not discard the order',
        message: describeError(error),
      });
    }
  };

  /**
   * Pay by card. With the internet down (ADR-0009) the card sheet still opens, to follow a
   * payment that is already open (closing the sheet never stops one), but it never starts a
   * new one: it says cards are unavailable only when no payment is open.
   */
  const startCard = () => {
    const revision = order.snapshot?.revision;
    if (revision === undefined) return;
    // A Finish & pay payment that got no answer: back to it, so its same press goes again.
    if (parked.current !== null && afterSend.current !== null) {
      setPayStage(parked.current);
      parked.current = null;
      return;
    }
    // A new payment waits for the hub's balance (the same press above may always go again).
    if (orderRefresh.stale) {
      toast.show({
        kind: 'warning',
        title: 'Refresh the ticket first',
        message: refreshBeforePaying('Pay'),
        id: 'pos-ticket-stale',
      });
      return;
    }
    if (recordsPayments) setSheet({ kind: 'pay', revision });
    else setSheet({ kind: 'card', revision, ...(cardsOffline ? { offline: true } : {}) });
  };

  const askDiscard = () => {
    if (sent) setSheet({ kind: 'cancel' });
    else if (lines.length === 0) void cancel('discarded');
    else setSheet({ kind: 'confirm-discard' });
  };

  const saveNote = (note: string) => {
    setSheet(null);
    const { note: _old, ...rest } = order.fulfillment;
    void apply(
      [{ type: 'FulfillmentSet', fulfillment: note === '' ? rest : { ...rest, note } }],
      'change the note',
    );
  };

  // F1–F8 pick categories, Ctrl+S sends, Esc discards a draft or finishes a sent order
  // (BLUEPRINT §13.4). Sheets own their keys.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const reserved =
        CATEGORY_KEYS.includes(event.key) ||
        ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's');
      if (
        sp1 &&
        (building || sheet?.kind === 'options') &&
        (sheet === null || sheet.kind === 'options') &&
        override === null &&
        !event.repeat &&
        CATEGORY_KEYS.includes(event.key) &&
        !document.querySelector('[role="dialog"], dialog[open]')
      ) {
        event.preventDefault();
        const target = view.categories[CATEGORY_KEYS.indexOf(event.key)];
        if (target !== undefined) chooseCategory(target.id);
        return;
      }
      if (
        sheet !== null ||
        override !== null ||
        building ||
        busy ||
        document.querySelector('[role="dialog"], dialog[open]')
      ) {
        if (reserved) event.preventDefault();
        return;
      }
      if (event.repeat) {
        if (
          CATEGORY_KEYS.includes(event.key) ||
          event.key === 'Escape' ||
          ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's')
        )
          event.preventDefault();
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest('input, textarea, select, [contenteditable="true"]')
      )
        return;
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        /^[0-9]$/.test(event.key)
      ) {
        event.preventDefault();
        const recent = event.timeStamp - digits.current.at < 1000 ? digits.current.value : '';
        const value = Math.min(99, Number(`${recent}${event.key}`));
        if (value > 0) {
          digits.current = { value: String(value), at: event.timeStamp };
          setQuantity(value);
        }
        return;
      }
      const fIndex = CATEGORY_KEYS.indexOf(event.key);
      if (fIndex !== -1) {
        const category = view.categories[fIndex];
        if (category !== undefined) {
          event.preventDefault();
          chooseCategory(category.id);
        }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        requestFinish();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (quantity !== 1) {
          resetQuantity();
          return;
        }
        if (sent) onDone();
        else askDiscard();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  });

  return (
    <section className={sp1 ? 'pos-entry pos-entry-sp1' : 'pos-entry'} aria-label="Order entry">
      <nav className="pos-categories" aria-label="Categories">
        <TileGrid label="Categories" columns={Math.max(1, view.categories.length)}>
          {view.categories.map((c, i) => (
            <Tile
              key={c.id}
              icon={pictureFor(c.name, 'group')}
              label={c.name}
              detail={CATEGORY_KEYS[i]}
              selected={c.id === categoryId}
              onPress={() => {
                chooseCategory(c.id);
              }}
            />
          ))}
        </TileGrid>
      </nav>
      {builder !== undefined && builder !== null && (!sp1 || pizzaTab) ? (
        <div className="pos-items pos-work-builder">{builder}</div>
      ) : (
        <div
          className={sp1 ? 'pos-items pos-items-sp1 pb-sp1' : 'pos-items'}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.ctrlKey || event.metaKey || event.altKey) return;
            const target = event.target;
            const button = target instanceof HTMLElement ? target.closest('button') : null;
            if (button === null) return;
            event.preventDefault();
            if (!event.repeat && !button.disabled) button.click();
          }}
        >
          {/* SP-1 shows the quantity in the action corner instead. */}
          {!sp1 && (
            <p className="pos-muted">
              Next item quantity:{' '}
              <output aria-label="Next item quantity" aria-live="polite">
                {quantity}
              </output>{' '}
              · Digits set quantity · Tab to an item, Enter adds · Esc clears
            </p>
          )}
          {sp1 ? (
            <>
              {/* SP-1 (owner photos, 2026-11-09): the items in a fixed row that pages, the
                  chosen item's choices in one grid under it, its buttons in the corner. */}
              <PagedGrid
                label="Items"
                columns={4}
                rows={2}
                resetKey={categoryId}
                className="pb-band pos-items-band"
              >
                {items.map((item) => (
                  <Tile
                    key={item.id}
                    icon={pictureFor(
                      item.name,
                      item.kind === 'PIZZA' ? 'specialty' : 'item',
                      item.id,
                    )}
                    label={item.name}
                    detail={
                      item.kind === 'PIZZA'
                        ? `from ${priceRange(item).split(' – ')[0] ?? ''}`
                        : priceRange(item)
                    }
                    disabled={!item.available || busy || building}
                    selected={sheet?.kind === 'options' && sheet.item.id === item.id}
                    badge={item.available ? undefined : '86'}
                    badgeTone="danger"
                    badgeLabel="sold out"
                    onPress={() => {
                      void tapItem(item);
                    }}
                  />
                ))}
              </PagedGrid>
              {items.length === 0 && <p className="pos-muted">Nothing in this category.</p>}
              {sheet?.kind === 'options' ? (
                <ItemOptionsPanel
                  key={`${sheet.item.id}|${sheet.lineId ?? ''}`}
                  view={view}
                  item={sheet.item}
                  quantity={sheet.quantity}
                  {...optionsActions(sheet)}
                />
              ) : (
                <p className="pb-band-empty pb-band-ingredients pos-sp1-hint">
                  Tap an item. Its choices show here.
                </p>
              )}
            </>
          ) : (
            <TileGrid label="Items" minTileWidth={160}>
              {items.map((item) => (
                <Tile
                  key={item.id}
                  icon={pictureFor(
                    item.name,
                    item.kind === 'PIZZA' ? 'specialty' : 'item',
                    item.id,
                  )}
                  label={item.name}
                  detail={
                    item.kind === 'PIZZA'
                      ? `from ${priceRange(item).split(' – ')[0] ?? ''}`
                      : priceRange(item)
                  }
                  disabled={!item.available || busy || building}
                  badge={item.available ? undefined : '86'}
                  badgeTone="danger"
                  badgeLabel="sold out"
                  onPress={() => {
                    void tapItem(item);
                  }}
                />
              ))}
              {items.length === 0 && <p className="pos-muted">Nothing in this category.</p>}
            </TileGrid>
          )}
        </div>
      )}
      <Ticket
        order={order}
        typeChosen={typeChosen}
        finishOpen={deliveryStuck}
        notice={
          <>
            {orderRefresh.stale && (
              <NotUpToDate
                refreshing={orderRefresh.refreshing}
                onRefresh={() => {
                  void refresh();
                }}
              />
            )}
            {!sent &&
              order.snapshot?.channel !== 'AI_PHONE' &&
              order.snapshot?.channel !== 'WEB' && (
                <LastOrderBanner
                  menu={menu}
                  fulfillmentType={order.fulfillment.type}
                  scheduledAt={order.fulfillment.scheduledAt}
                />
              )}
            {order.snapshot?.channel === 'AI_PHONE' || order.snapshot?.channel === 'WEB' ? (
              <>
                {/* R-07: an allergy on the call is flagged for everyone checking the order. */}
                <AllergyNotice
                  notes={[
                    order.snapshot.fulfillment.note,
                    ...order.snapshot.cart.lines.map((l) => l.note),
                  ]}
                />
                {customerAccess && (
                  <AiCallerCard
                    key={order.id}
                    orderId={order.id}
                    sent={sent}
                    source={order.snapshot.channel === 'WEB' ? 'WEB' : 'AI_PHONE'}
                    {...(order.snapshot.quote.ok
                      ? { totalCents: order.snapshot.quote.totalCents }
                      : {})}
                  />
                )}
              </>
            ) : undefined}
          </>
        }
        lines={lines}
        draft={draft}
        busy={busy}
        sent={sent}
        selectedLineId={
          editingLineId ??
          (sheet?.kind === 'options'
            ? sheet.lineId
            : sheet?.kind === 'lunch'
              ? sheet.flow?.editLineId
              : null)
        }
        onLine={openLine}
        onRemoveLine={removeFromTicket}
        specials={specials}
        onRemoveSpecial={(special) => {
          removeSpecial(special.key);
        }}
        onRemoveDraft={onCancelBuilder === undefined ? undefined : removeDraft}
        onToggleComplimentary={(ruleId, declined) => {
          if (!isConfirmed(order)) return;
          void apply([{ type: 'ComplimentaryChanged', ruleId, declined }], 'change the free items');
        }}
        onNote={() => {
          setSheet({ kind: 'note' });
        }}
        onCustomer={
          customerAccess
            ? () => {
                setSheet({ kind: 'customer' });
              }
            : undefined
        }
        onSend={() => {
          requestFinish();
        }}
        recordsPayments={recordsPayments}
        onDelivery={
          customerAccess
            ? () => {
                setSheet({ kind: 'delivery' });
              }
            : undefined
        }
        onChangeToDelivery={
          customerAccess && !sent
            ? () => {
                // Orders start as pickup (POS_LAYOUT.md); one tap makes it delivery and
                // opens the delivery details (customer and address).
                void apply(
                  [
                    {
                      type: 'FulfillmentSet',
                      fulfillment: { ...order.fulfillment, type: 'DELIVERY' },
                    },
                  ],
                  'change to delivery',
                ).then((accepted) => {
                  if (!accepted) return;
                  chooseType();
                  setSheet({ kind: 'delivery' });
                });
              }
            : undefined
        }
        onHistory={
          customerAccess && order.snapshot?.customer
            ? () => {
                setSheet({ kind: 'history' });
              }
            : undefined
        }
        onPayCard={
          (canPayByCard || recordsPayments) && payable(order)
            ? () => {
                startCard();
              }
            : undefined
        }
        onPaymentRecord={
          recordsPayments && order.queued === 0 && hasPaymentRecord(order)
            ? () => {
                const revision = order.snapshot?.revision;
                if (revision !== undefined) setSheet({ kind: 'payment-record', revision });
              }
            : undefined
        }
        onRefundCard={
          canPayByCard && refundable(order)
            ? () => {
                setSheet({ kind: 'refund' });
              }
            : undefined
        }
        onDone={onDone}
        onDiscard={askDiscard}
        onCancelOrder={() => {
          setSheet({ kind: 'cancel' });
        }}
        actionsInCorner={sp1}
      />
      {sp1 && (
        <div className="pos-corner">
          {!(builder !== undefined && builder !== null && pizzaTab) &&
            !sent &&
            sheet?.kind !== 'options' && (
              <div className="pos-corner-items" role="group" aria-label="Next item">
                <span className="pos-corner-hint">Qty</span>
                <Button
                  aria-label="Fewer"
                  disabled={quantity <= 1}
                  onClick={() => {
                    setQuantity((q) => Math.max(1, q - 1));
                  }}
                >
                  −
                </Button>
                <output
                  className="pos-corner-qty"
                  aria-label="Next item quantity"
                  aria-live="polite"
                >
                  {quantity}
                </output>
                <Button
                  aria-label="One more"
                  disabled={quantity >= 99}
                  onClick={() => {
                    setQuantity((q) => Math.min(99, q + 1));
                  }}
                >
                  +
                </Button>
              </div>
            )}
          {canSetSoldOut && (
            <Button
              aria-label="Sold out items (86)"
              onClick={() => {
                setSheet({ kind: 'sold-out' });
              }}
            >
              86
            </Button>
          )}
          <OrderActions
            className="pos-corner-order"
            busy={busy}
            sent={sent}
            canSend={lines.length > 0 && (order.snapshot?.quote.ok !== false || deliveryStuck)}
            onSend={() => {
              requestFinish();
            }}
            recordsPayments={recordsPayments}
            onPayCard={
              (canPayByCard || recordsPayments) && payable(order)
                ? () => {
                    startCard();
                  }
                : undefined
            }
            onPaymentRecord={
              recordsPayments && order.queued === 0 && hasPaymentRecord(order)
                ? () => {
                    const revision = order.snapshot?.revision;
                    if (revision !== undefined) setSheet({ kind: 'payment-record', revision });
                  }
                : undefined
            }
            onRefundCard={
              canPayByCard && refundable(order)
                ? () => {
                    setSheet({ kind: 'refund' });
                  }
                : undefined
            }
            onDiscounts={() => {
              setSheet({ kind: 'discounts' });
            }}
            onLunchSpecials={lunchOffered ? openLunch : undefined}
            onDone={onDone}
            onDiscard={askDiscard}
            onCancelOrder={() => {
              setSheet({ kind: 'cancel' });
            }}
            escTaken={building || sheet?.kind === 'options'}
          />
        </div>
      )}

      {sheet?.kind === 'delivery' && customerAccess && (
        <DeliverySheet
          order={order}
          busy={busy}
          onClose={() => {
            setSheet(null);
          }}
          onCustomer={() => {
            setSheet({ kind: 'customer' });
          }}
          onRecheck={() => {
            const { deliveryZoneId: _zone, ...fulfillment } = order.fulfillment;
            void apply([{ type: 'FulfillmentSet', fulfillment }], 'check delivery again');
          }}
          onPickup={() => {
            const { deliveryZoneId: _zone, ...fulfillment } = order.fulfillment;
            void apply(
              [{ type: 'FulfillmentSet', fulfillment: { ...fulfillment, type: 'PICKUP' } }],
              'change to pickup',
            ).then((accepted) => {
              if (!accepted) return;
              chooseType();
              setSheet((current) => (current?.kind === 'delivery' ? null : current));
            });
          }}
          onDineIn={() => {
            const { deliveryZoneId: _zone, ...fulfillment } = order.fulfillment;
            void apply(
              [{ type: 'FulfillmentSet', fulfillment: { ...fulfillment, type: 'DINE_IN' } }],
              'change to dine-in',
            ).then((accepted) => {
              if (!accepted) return;
              chooseType();
              setSheet((current) => (current?.kind === 'delivery' ? null : current));
            });
          }}
        />
      )}
      {finish?.step === 'type' && (
        <FinishOrderSheet
          busy={busy}
          then={sendWords}
          onChoose={chooseAtFinish}
          onClose={finishStops}
        />
      )}
      {finish?.step === 'table' && (
        <TableNumberSheet
          open
          busy={busy}
          enterLabel="Continue"
          onClose={() => {
            setFinish((current) => (current === null ? null : { ...current, step: 'type' }));
          }}
          onSkip={() => {
            void setType({ type: 'DINE_IN' });
          }}
          onSubmit={(tableNumber) => {
            void setType({ type: 'DINE_IN', tableNumber });
          }}
        />
      )}
      {finish?.step === 'schedule' && (
        <ScheduleSheet
          open
          busy={busy}
          submitLabel="Continue"
          onClose={() => {
            setFinish((current) => (current === null ? null : { ...current, step: 'type' }));
          }}
          onSubmit={(scheduledAt) => {
            void setType({ type: 'PICKUP', scheduledAt });
          }}
        />
      )}
      {finish?.step === 'customer' && customerAccess && (
        <CustomerSheet
          {...customerAccess}
          attached={order.snapshot?.customer}
          onClose={() => {
            // The sheet closes itself after a customer is attached: then the send goes on.
            if (!finishSelected.current) {
              finishStops();
              return;
            }
            setFinish((current) =>
              current === null ? null : { ...current, step: 'next', customerAsked: true },
            );
          }}
          onSelect={async (selection) => {
            const accepted = await apply(
              [{ type: 'CustomerSelected', selection }],
              'select a customer',
            );
            // Removing the customer here does not finish the order.
            finishSelected.current = accepted && selection !== null;
            return accepted;
          }}
        />
      )}
      {finish?.step === 'delivery' && customerAccess && (
        <DeliverySheet
          order={order}
          busy={busy}
          // Goes on to Finish & pay: nothing is sent from here.
          continueLabel="Continue"
          onContinue={() => {
            setFinish((current) =>
              current === null ? null : { ...current, step: 'next', deliveryReviewed: true },
            );
          }}
          onClose={finishStops}
          onCustomer={() => {
            finishSelected.current = false;
            setFinish((current) => (current === null ? null : { ...current, step: 'customer' }));
          }}
          onRecheck={() => {
            const { deliveryZoneId: _zone, ...fulfillment } = order.fulfillment;
            void apply([{ type: 'FulfillmentSet', fulfillment }], 'check delivery again');
          }}
          onPickup={() => {
            void setType({ type: 'PICKUP' });
          }}
          onDineIn={() => {
            // Asks for the table as Finish order does; "No table number" sets the type too.
            setFinish((current) => (current === null ? null : { ...current, step: 'table' }));
          }}
        />
      )}
      {payStage !== null && (
        <FinishPaySheet
          key={`${order.id}:${String(payEpoch)}`}
          order={order}
          lines={lines}
          offers={{
            cash: recordsPayments,
            credit: recordsPayments,
            // The hub's own card reader, behind its switch (ADR-0014 turns it off).
            card: canPayByCard && !cardsOffline && order.queued === 0,
          }}
          stage={payStage}
          onDone={(choice) => {
            void finishAndPay(choice);
          }}
          onRecordAgain={recordAgain}
          onSendToKitchen={() => {
            void sendToKitchenAgain();
          }}
          onNext={() => {
            // Once: the second Enter of a double press finds nothing left to do.
            const sentOrder = sentRef.current;
            if (sentOrder !== null && resultGoesOn(payStage)) leaveSent(sentOrder, false);
          }}
          onClose={closeFinishPay}
        />
      )}
      {sheet?.kind === 'history' && customerAccess && order.snapshot?.customer && (
        <OrderHistorySheet
          key={`${order.id}:${order.snapshot.customer.customerId}`}
          order={order}
          onClose={() => {
            setSheet(null);
          }}
          onConfirm={async (event) => {
            const accepted = await apply([event], 'repeat a previous order');
            if (accepted) setSheet(null);
            return accepted;
          }}
        />
      )}
      {sheet?.kind === 'customer' && customerAccess && (
        <CustomerSheet
          {...customerAccess}
          attached={order.snapshot?.customer}
          initialCustomerId={sheet.initialCustomerId}
          initialPhone={sheet.initialPhone}
          onClose={() => {
            setSheet(null);
          }}
          onSelect={(selection) =>
            apply([{ type: 'CustomerSelected', selection }], 'select a customer')
          }
        />
      )}
      {!sp1 && sheet?.kind === 'options' && (
        <OptionsSheet
          key={`${sheet.item.id}|${sheet.lineId ?? ''}`}
          view={view}
          item={sheet.item}
          quantity={sheet.quantity}
          {...optionsActions(sheet)}
        />
      )}
      {sheet?.kind === 'line' &&
        (() => {
          const lineId = sheet.lineId;
          const line = lines.find((l) => l.lineId === lineId);
          const cartLine = cartLineOf(lineId);
          if (line === undefined || cartLine === undefined) return null;
          /** The line with this note (as the builder does: trimmed, none when blank). */
          const withNote = (note: string): CartLine & { lineId: string } => {
            const { note: _old, ...rest } = cartLine;
            return note === '' ? { ...rest, lineId } : { ...rest, lineId, note };
          };
          return (
            <LineSheet
              line={line}
              cartLine={cartLine}
              onQuantity={(quantity, note) => {
                setSheet(null);
                void apply(
                  [{ type: 'LineChanged', lineId, line: { ...withNote(note), quantity } }],
                  `change ${line.name} to ${String(quantity)}`,
                );
              }}
              onNote={(note) => {
                setSheet(null);
                void apply(
                  [{ type: 'LineChanged', lineId, line: withNote(note) }],
                  `change the note on ${line.name}`,
                );
              }}
              onRemove={() => {
                setSheet(null);
                removeLine(lineId, line.name);
              }}
              onClose={() => {
                setSheet(null);
              }}
            />
          );
        })()}
      {sheet?.kind === 'confirm-discard' && (
        <Sheet
          open
          onClose={() => {
            setSheet(null);
          }}
          title="Discard the whole order?"
          initialFocusRef={keepOrderFocus}
          actions={
            <>
              {/* The safe answer has the focus: Enter keeps the order (owner, 2026-11-14). */}
              <Button
                id={keepOrderId}
                variant="secondary"
                size="lg"
                onClick={() => {
                  setSheet(null);
                }}
              >
                Keep order
              </Button>
              <Button
                variant="danger"
                size="lg"
                onClick={() => {
                  setSheet(null);
                  void cancel('discarded');
                }}
              >
                Discard
              </Button>
            </>
          }
        >
          <p>
            {lines.length} line{lines.length === 1 ? '' : 's'} will be thrown away. Nothing has been
            sent to the kitchen.
          </p>
        </Sheet>
      )}
      {sheet?.kind === 'cancel' && (
        <ReasonSheet
          title={`Cancel order #${String(order.snapshot?.displayNumber ?? '—')}?`}
          commitLabel="Cancel order"
          quickReasons={CANCEL_REASONS}
          busy={busy}
          onCommit={(reason) => {
            setSheet(null);
            void cancel(reason);
          }}
          onClose={() => {
            setSheet(null);
          }}
        />
      )}
      {sheet?.kind === 'card' && (
        <CardPaymentSheet
          key={order.id}
          orderId={order.id}
          revision={sheet.revision}
          dismissOnBackdrop={false}
          noStart={
            sheet.offline === true
              ? 'Internet offline: cards unavailable. No card payment is open on this order: take cash.'
              : sheet.resumeOnly === true
                ? 'No card payment is open on this order. A payment already taken holds its price; ask a manager to change the order.'
                : order.queued > 0
                  ? 'This order has changes still waiting for the hub. Wait until they are sent, then try the card again.'
                  : undefined
          }
          onPaid={() => {
            cardPaid.current = true;
            void refresh(order);
          }}
          onClose={() => {
            setSheet(null);
            if (sheet.afterFinish === true && cardPaid.current) {
              // Sent by Done and paid: on to the next order.
              cardPaid.current = false;
              onSent(order, false);
              return;
            }
            // Not paid (or the payment may have finished while the sheet was closing): the
            // order stays here, sent, showing the hub's order.
            void refresh(order);
          }}
        />
      )}
      {sheet?.kind === 'pay' && (
        <PaySheet
          key={order.id}
          orderId={order.id}
          displayNumber={order.snapshot?.displayNumber ?? null}
          dueCents={order.snapshot?.quote.ok === true ? order.snapshot.quote.totalCents : 0}
          delivery={order.snapshot?.fulfillment.type === 'DELIVERY'}
          // M6-T07b: the sheet asks the hub what is due (a partly paid order is finished
          // here too); the lines are only for a split by item.
          lines={
            order.snapshot?.quote.ok === true
              ? order.snapshot.quote.lines.map((line) => ({
                  lineId: line.lineId,
                  label: `${line.quantity > 1 ? `${String(line.quantity)} × ` : ''}${line.kitchen.name}`,
                  cents: line.taxableCents,
                }))
              : undefined
          }
          blocked={
            order.queued > 0
              ? 'This order has changes still waiting for the hub. Take the payment, and record it here once they are sent.'
              : undefined
          }
          onPaid={() => {
            void refresh(order);
          }}
          onClose={() => {
            setSheet(null);
            void refresh(order);
          }}
        />
      )}
      {sheet?.kind === 'payment-record' && (
        <PaymentRecordSheet
          key={order.id}
          orderId={order.id}
          revision={order.snapshot?.revision ?? sheet.revision}
          displayNumber={order.snapshot?.displayNumber ?? null}
          canRefund={canRefundPayment}
          onChanged={() => {
            void refresh(order);
          }}
          onClose={() => {
            setSheet(null);
            void refresh(order);
          }}
        />
      )}
      {sheet?.kind === 'refund' && (
        <RefundSheet
          orderId={order.id}
          displayNumber={order.snapshot?.displayNumber ?? null}
          initialReason={sheet.reason}
          onRefunded={() => {
            if (sheet.afterCancel !== true) void refresh(order);
          }}
          onClose={() => {
            setSheet(null);
            if (sheet.afterCancel === true) {
              onDiscarded();
              return;
            }
            void refresh(order);
          }}
        />
      )}
      {sheet?.kind === 'sold-out' && (
        <SoldOutSheet
          menu={menu}
          onChanged={onMenuChanged}
          onClose={() => {
            setSheet(null);
          }}
        />
      )}
      {sheet?.kind === 'discounts' && (
        <DiscountSheet
          menu={menu}
          order={order}
          busy={busy}
          hubAway={hubAway}
          onChoose={(code, label, needsManager) => {
            // Closed first: the hub's answer shows on the ticket, and a manager PIN, when the
            // hub asks for one, opens on its own sheet.
            setSheet(null);
            if (!needsManager) {
              void apply(chooseEvents(order, code), label);
              return;
            }
            // Ask the hub first: were it away, the change would queue unapproved and the hub
            // would refuse it later, holding the order (and its send) for a person.
            setBusy(true);
            void client.reload(order).then(
              () => {
                setBusy(false);
                void apply(chooseEvents(order, code), label);
              },
              (error: unknown) => {
                setBusy(false);
                toast.show({
                  kind: 'warning',
                  title: NEEDS_HUB,
                  message: isHubAway(error)
                    ? 'The hub is not answering. Nothing was changed; try again when it is back.'
                    : describeError(error),
                });
              },
            );
          }}
          onRemove={() => {
            setSheet(null);
            void apply(removeEvents(order), 'remove the discount');
          }}
          onClose={() => {
            setSheet(null);
          }}
        />
      )}
      {sheet?.kind === 'lunch' && (
        <LunchSheet
          menu={menu}
          view={view}
          channel={lunchChannel}
          busy={busy}
          flow={sheet.flow}
          editing={
            sheet.flow?.editLineId === undefined ? undefined : cartLineOf(sheet.flow.editLineId)
          }
          now={lunchAt}
          timeZone={lunchTimeZone}
          onSpecial={(comboId) => {
            lunchGo({ comboId, instance: newLineId().replace(/^l-/, ''), slot: 0, lines: [] });
          }}
          onItem={(itemId) => {
            const flow = sheet.flow;
            if (flow !== undefined) lunchGo({ ...flow, itemId });
          }}
          onLine={(line) => {
            const flow = sheet.flow;
            if (flow === undefined) return;
            lunchGo(
              answered(menu, flow, {
                ...line,
                lineId: flow.editLineId ?? line.lineId ?? newLineId(),
              }),
            );
          }}
          onChooseAgain={() => {
            const flow = sheet.flow;
            if (flow !== undefined)
              setSheet({ kind: 'lunch', flow: { ...flow, itemId: undefined } });
          }}
          onClose={() => {
            setSheet(null);
          }}
        />
      )}
      {sheet?.kind === 'note' && (
        <NoteSheet
          initial={order.fulfillment.note ?? ''}
          busy={busy}
          onSave={saveNote}
          onClose={() => {
            setSheet(null);
          }}
        />
      )}
      {conflict !== null && (
        <CouponConflictSheet
          label={conflict.label}
          busy={busy}
          onRemoveAndChange={() => {
            const { retry, what } = conflict;
            setConflict(null);
            void apply(retry, what);
          }}
          onKeep={() => {
            setConflict(null);
          }}
        />
      )}
      {override !== null && (
        <OverrideSheet
          permission={override.permission}
          what={override.what}
          challenge={override.challenge}
          onApproved={(overrideId) => {
            const { retry } = override;
            setOverride(null);
            retry(overrideId);
          }}
          onClose={() => {
            setOverride(null);
          }}
        />
      )}
    </section>
  );
}
