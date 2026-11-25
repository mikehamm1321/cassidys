import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CartLine, MenuDocument, MenuItem, OrderSnapshot } from '@cassidys/contracts';
import { Button, StatusHeader, useToast, type StatusLightProps } from '@cassidys/ui';
import logoUrl from '../assets/cassidys-logo.svg';
import {
  ApiError,
  describeError,
  deviceToken,
  fetchLocation,
  getOrder,
  getPublishedMenu,
  logout,
  onSignedOut,
  openOrdersFeed,
  quoteCart,
  restoreSession,
  setStaffToken,
  staffToken,
  type HubLocation,
  type StaffSession,
} from '../api';
import { LoginScreen } from '../login/LoginScreen';
import { takePairingCode } from '@cassidys/contracts';
import { PairingScreen } from '../login/PairingScreen';
import { HomeScreen } from '../home/HomeScreen';
import { menuView } from '../order/menuView';
import { PizzaBuilder, type PizzaLock, type PizzaPreview } from '../builder';
import { OrderEntryScreen, type PizzaEdit } from '../order/OrderEntryScreen';
import { OrdersBoard } from '../board/OrdersBoard';
import { CardAttention } from '../payments/CardAttention';
import { PrintManager } from '../printing/PrintManager';
import { DriverShifts } from '../drivers/DriverShifts';
import { DispatchBoard } from '../dispatch/DispatchBoard';
import { CallerInbox, type CallerReviewRequest } from '../customers/CallerInbox';
import { createDrainer, memoryOutbox, openOutbox } from '../outbox';
import type { LocalOrder, OutboxEntry, OutboxStore } from '../outbox/types';
import { createOrderClient, deliver, isHubAway, localFromSnapshot } from '../sync';
import { reconcileOrder, withoutCustomerDetails } from '../sync/localOrder';
import { openMenuFeed, type OrdersFeedOptions } from '../api/realtime';
import { QueueBanner, type LostOrder } from './QueueBanner';
import { HubDownStart } from './HubDownStart';
import { canUpdateNow, updateAction, useNewBuild, type UpdateSituation } from './useNewBuild';
import { screenTitle, type ReturnScreen, type Screen } from './screens';
import { useHubStatus } from './useHubStatus';
import { useTakenPayments } from './useTakenPayments';
import { TakenPaymentsBanner } from './TakenPaymentsBanner';
import { useIdleTimeout } from './useIdleTimeout';
import { usePrinterHealth } from './usePrinterHealth';
import { PrinterAlert } from './PrinterAlert';
import { useReaderHealth } from './useReaderHealth';
import { useDraftOrdersWatch } from './useAiOrdersWaiting';
import { ArrivalMarkers, ArrivalSoundSwitch } from './arrivals';
import { OnlineOrderingSwitch } from '../online/OnlineOrderingSwitch';
import { NoSaleButton } from '../register/NoSaleButton';
import { useRegisterDrawer } from '../register/useRegisterDrawer';
import { MyShifts } from '../shifts/MyShifts';
import { snapshotOrderLabel } from '../board/orderName';

/** Shown in the header until the hub names the location. */
const DEFAULT_LOCATION_NAME = "Cassidy's Pizza";

function initialScreen(): Screen {
  // Read (and take out of the address) even when it will not be used.
  const linkCode = takePairingCode(window);
  if (deviceToken() === undefined) return { kind: 'pairing', linkCode };
  if (staffToken() === undefined) return { kind: 'login' };
  return { kind: 'checking' };
}

/** Opens the live menu feed (M8-T08c); tests hand in a fake. */
export type MenuFeedOpener = (options: { locationId: string; onChanged: () => void }) => {
  close: () => void;
};

/** Opens the live order feed (M3-T12); tests hand in a fake. */
export type OrdersFeedOpener = (
  options: Pick<OrdersFeedOptions, 'locationId' | 'onEvent' | 'onResync'>,
) => { close: () => void };

/** How long opening the terminal's storage may take before the screen says it failed. */
export const STORE_OPEN_LIMIT_MS = 10_000;

export interface ShellProps {
  /** The terminal outbox; IndexedDB is opened when none is given (tests pass a memory store). */
  outbox?: OutboxStore | undefined;
  /** Opens the terminal's own storage (IndexedDB when none is given; tests make it fail). */
  openStore?: (() => Promise<OutboxStore>) | undefined;
  /**
   * The live menu feed. The hub's socket when none is given; unit tests, which script fetch
   * only, open none unless they pass one.
   */
  menuFeed?: MenuFeedOpener | undefined;
  /** The live order feed, the same way. */
  ordersFeed?: OrdersFeedOpener | undefined;
  /** Loads the new build (tests watch it). */
  reloadPage?: (() => void) | undefined;
}

const reloadThisPage = () => {
  window.location.reload();
};

/**
 * The POS shell (M3-T06): status header on every screen plus the
 * pairing → login → order type → order entry state machine. It also owns the
 * terminal outbox (M3-T13): the order on screen is saved on the device, every
 * hub call that could not be delivered waits in the queue, and the queue is
 * replayed in order each time the hub answers a health probe.
 */
export function Shell({
  outbox,
  openStore,
  menuFeed,
  ordersFeed,
  reloadPage = reloadThisPage,
}: ShellProps) {
  const toast = useToast();
  const [screen, setScreen] = useState<Screen>(initialScreen);
  const [session, setSession] = useState<StaffSession | null>(null);
  const [callerReview, setCallerReview] = useState<CallerReviewRequest>();
  const [location, setLocation] = useState<HubLocation | undefined>(undefined);
  const [menu, setMenu] = useState<MenuDocument | undefined>(undefined);
  const [menuError, setMenuError] = useState<string | undefined>(undefined);
  /** The one Pizza group of the SP-1 order screen, where "Take an order" opens. */
  const pizzaGroupId = useMemo(() => {
    if (menu === undefined) return undefined;
    const view = menuView(menu, { onePizzaGroup: true });
    return view.categories.find((c) => {
      const items = view.itemsIn(c.id);
      return items.length > 0 && items.every((item) => item.kind === 'PIZZA');
    })?.id;
  }, [menu]);
  const { state: hub, internet, probes } = useHubStatus();
  // ADR-0009: with the internet down, cards cannot be authorized: cash only.
  const cardsOffline = internet === 'down' && location?.cardPayments === true;
  const printerHealth = usePrinterHealth(session !== null);
  const readerLight = useReaderHealth(session !== null, location?.cardPayments === true);
  // M6-T11: "No sale" shows on terminals that have a cash drawer; asked again after the
  // Print manager, where a manager sets it.
  const registerDrawer = useRegisterDrawer(session?.sessionId, screen.kind === 'printing');
  const screenRef = useRef(screen);
  screenRef.current = screen;
  // Bumped on every realtime order event; the open orders board refetches on it (M3-T14).
  const [boardVersion, setBoardVersion] = useState(0);
  // Bumped only for events that may move the waiting AI and web counts (the hooks coalesce).
  const [draftsVersion, setDraftsVersion] = useState(0);
  // Bumped when the live feed says the order on screen moved on and it could not be fetched.
  const [hubMoved, setHubMoved] = useState(0);
  // Asked on every signed-in screen: the header marker (w12) shows them everywhere.
  const aiWatch = useDraftOrdersWatch('AI_PHONE', session !== null, draftsVersion);
  const aiWaiting = aiWatch.count;

  // M8-T02b: orders from the shop's website wait for a person, like AI phone orders.
  const webWatch = useDraftOrdersWatch(
    'WEB',
    session !== null && location?.onlineOrdering === true,
    draftsVersion,
  );
  const webWaiting = webWatch.count;

  // The terminal outbox: IndexedDB on a terminal; unit tests hand in a memory store.
  const [store, setStore] = useState<OutboxStore | undefined>(
    () =>
      outbox ??
      (openStore === undefined && import.meta.env.MODE === 'test' ? memoryOutbox() : undefined),
  );
  const storeRef = useRef(store);
  storeRef.current = store;
  /** The storage did not open (full disk, a broken profile) or took too long. */
  const [storeFailed, setStoreFailed] = useState(false);
  /** Carrying on with the in-memory store: nothing here survives a reload. */
  const [memoryOnly, setMemoryOnly] = useState(false);
  const [storeAttempt, setStoreAttempt] = useState(0);
  const openStoreRef = useRef(openStore);
  openStoreRef.current = openStore;
  useEffect(() => {
    if (store !== undefined) return;
    let cancelled = false;
    const slow = setTimeout(() => {
      if (!cancelled) setStoreFailed(true);
    }, STORE_OPEN_LIMIT_MS);
    (openStoreRef.current ?? openOutbox)().then(
      (opened) => {
        clearTimeout(slow);
        // Late but open: take it, unless the cashier already chose to carry on without it.
        if (cancelled) return;
        setStoreFailed(false);
        setStore(opened);
      },
      () => {
        clearTimeout(slow);
        if (!cancelled) setStoreFailed(true);
      },
    );
    return () => {
      cancelled = true;
      clearTimeout(slow);
    };
  }, [store, storeAttempt]);
  const retryStore = useCallback(() => {
    setStoreFailed(false);
    setStoreAttempt((n) => n + 1);
  }, []);
  const carryOnInMemory = useCallback(() => {
    setMemoryOnly(true);
    setStoreFailed(false);
    setStore(memoryOutbox());
  }, []);
  const client = useMemo(
    () => (store === undefined ? undefined : createOrderClient(store)),
    [store],
  );
  const drain = useMemo(
    () => (store === undefined ? undefined : createDrainer(store, deliver)),
    [store],
  );
  const [queue, setQueue] = useState<{
    count: number;
    stuck: OutboxEntry[];
    /** Entries the hub refused for good, every one of them. */
    refused: number;
    /** Per order: when its first waiting change was made, and how many wait. */
    orders: Readonly<Record<string, { firstAt: string; changes: number }>>;
  }>({
    count: 0,
    stuck: [],
    refused: 0,
    orders: {},
  });
  const refreshQueue = useCallback(async () => {
    const current = storeRef.current;
    if (current === undefined) return;
    const entries = await current.list();
    const stuck: OutboxEntry[] = [];
    let refused = 0;
    const seen = new Set<string>();
    const orders: Record<string, { firstAt: string; changes: number }> = {};
    for (const entry of entries) {
      const known = orders[entry.orderId];
      orders[entry.orderId] = {
        firstAt: known?.firstAt ?? entry.createdAt,
        changes: (known?.changes ?? 0) + 1,
      };
      if (entry.lastError !== undefined) refused += 1;
      if (entry.lastError !== undefined && !seen.has(entry.orderId)) {
        seen.add(entry.orderId);
        stuck.push(entry);
      }
    }
    setQueue({ count: entries.length, stuck, refused, orders });
  }, []);
  useEffect(() => {
    void refreshQueue();
  }, [refreshQueue, store]);

  // R-76: payments taken while the hub was away, kept on this terminal until a person
  // removes the reminder.
  const waitingOrderIds = useMemo(() => new Set(Object.keys(queue.orders)), [queue.orders]);
  const takenStoreFailed = useCallback(
    (what: 'save' | 'remove') => {
      toast.show({
        kind: 'error',
        title:
          what === 'save'
            ? 'The payment reminder could not be saved on this terminal'
            : 'The payment reminder could not be removed from this terminal',
        message:
          what === 'save'
            ? 'It stays on screen now, but will be gone after a reload. Write the payment down and tell a manager.'
            : 'It may come back after a reload. Remove it again then.',
      });
    },
    [toast],
  );
  const takenPayments = useTakenPayments({
    store,
    sessionId: session?.sessionId,
    hub,
    probes,
    waitingOrderIds,
    onStoreError: takenStoreFailed,
    remover: session
      ? { name: session.employee.displayName, employeeId: session.employee.id }
      : undefined,
  });
  const takenSeen = takenPayments.seen;
  const refusedOrderIds = useMemo(
    () => new Set([...queue.stuck.map((e) => e.orderId), ...takenPayments.unknownOrderIds]),
    [queue.stuck, takenPayments.unknownOrderIds],
  );

  // The order on screen is saved on the device, so a reload or a lock loses nothing.
  // Leaving it returns to where it was opened from: the order-type screen, or the board
  // on the tab it was opened from (the AI orders tab while working through AI calls).
  const returnRef = useRef<ReturnScreen>({ kind: 'home' });
  /** The menu group a new order opens on: Pizza for "Take an order" (Q-67). */
  const startCategoryRef = useRef<string | undefined>(undefined);
  /**
   * Drafts started with "Take an order" whose type the cashier has not chosen yet (Q-67):
   * Send asks it. Kept for this session only; a draft reopened after a reload is treated
   * as chosen, and Send still asks for whatever its type needs.
   */
  const typeUnchosen = useRef(new Set<string>());
  const showOrder = useCallback(
    (order: LocalOrder, from?: ReturnScreen, how?: 'pay') => {
      if (from !== undefined) returnRef.current = from;
      setScreen(how === 'pay' ? { kind: 'order', order, pay: true } : { kind: 'order', order });
      void storeRef.current?.saveOpenOrder(order);
      void refreshQueue(); // a change may have been queued rather than delivered
      // R-76: a payment recorded on this screen shows on the reminder at once, not a minute on.
      if (order.snapshot !== undefined) takenSeen(order.snapshot);
    },
    [refreshQueue, takenSeen],
  );
  /**
   * Leaves one order. An answer can arrive after Sign out or the idle lock (A7-02): then
   * only the saved copy goes, and the PIN screen stays.
   */
  const leaveOrder = useCallback((orderId: string) => {
    const current = screenRef.current;
    if (current.kind === 'order' && current.order.id === orderId) {
      setScreen(returnRef.current);
      returnRef.current = { kind: 'home' };
      startCategoryRef.current = undefined;
      void storeRef.current?.saveOpenOrder(undefined);
      return;
    }
    const saved = storeRef.current;
    void saved?.loadOpenOrder().then((open) => {
      if (open?.id === orderId) void saved.saveOpenOrder(undefined);
    });
  }, []);
  /** After sign-in: back to the order this terminal had open, else a new order. */
  const enter = useCallback(async (signedIn: StaffSession) => {
    if (
      !signedIn.permissions.includes('ORDER_CREATE') &&
      signedIn.permissions.includes('DELIVERY_DISPATCH')
    ) {
      setScreen({ kind: 'drivers' });
      return;
    }
    const saved = await storeRef.current?.loadOpenOrder();
    // Saved under whoever signed in before: the hub's privacy rule applies to this person too.
    const open =
      saved === undefined || signedIn.permissions.includes('CUSTOMER_VIEW')
        ? saved
        : withoutCustomerDetails(saved);
    setScreen(open === undefined ? { kind: 'home' } : { kind: 'order', order: open });
  }, []);

  // The pizza builder (M3-T08) opens beside the ticket (SP-1 flow, POS_LAYOUT.md) and
  // resolves a cart line, or nothing. Each opening is a fresh pizza (its own key).
  const [builder, setBuilder] = useState<{
    key: number;
    orderId: string;
    item: MenuItem;
    initial: CartLine | undefined;
    quantity: number;
    resolve: (line: CartLine | undefined) => void;
    /** Editing a ticket line: the builder offers Remove (wave 17). */
    edit: PizzaEdit | undefined;
    /** A lunch special's pizza: only its sizes, no specialty, no split (wave 21). */
    lock: PizzaLock | undefined;
  } | null>(null);
  const builderKey = useRef(0);
  /** The pizza being built, shown on the ticket as it takes shape. */
  const [pizzaPreview, setPizzaPreview] = useState<PizzaPreview | null>(null);
  const builderRef = useRef(builder);
  /** The open builder's own Next (SP-1: a tab tap finishes the pizza). */
  const finishBuilderRef = useRef<(() => boolean) | null>(null);
  builderRef.current = builder;
  const closeBuilder = useCallback((line: CartLine | undefined) => {
    builderRef.current?.resolve(line);
    builderRef.current = null;
    setBuilder(null);
    setPizzaPreview(null);
  }, []);
  const buildPizza = useCallback(
    (item: MenuItem, initial?: CartLine, quantity = 1, edit?: PizzaEdit, lock?: PizzaLock) =>
      new Promise<CartLine | undefined>((resolve) => {
        const current = screenRef.current;
        if (current.kind !== 'order') {
          resolve(undefined);
          return;
        }
        // One builder at a time: one still open (the Pizza tab's own, or another line
        // being edited) settles as cancelled, so no caller is left waiting on it.
        const open = builderRef.current;
        builderRef.current = null;
        open?.resolve(undefined);
        builderKey.current += 1;
        const next = {
          key: builderKey.current,
          orderId: current.order.id,
          item,
          initial,
          quantity,
          resolve,
          edit,
          lock,
        };
        // Known at once, so a close right after an open (a tab tapped as the Pizza tab
        // opens its builder) resolves it instead of leaving it behind.
        builderRef.current = next;
        setBuilder(next);
      }),
    [],
  );
  // A builder belongs to one order on screen. Leaving that order (idle lock,
  // sign-out, a 401, Discard) cancels it, so it never reappears over the next
  // order with a callback still bound to the old one.
  const builderOrderId =
    builder === null || screen.kind !== 'order' || screen.order.id !== builder.orderId
      ? undefined
      : builder.orderId;
  useEffect(() => {
    if (builder !== null && builderOrderId === undefined) {
      builder.resolve(undefined);
      setBuilder(null);
      setPizzaPreview(null);
    }
  }, [builder, builderOrderId]);

  const toLogin = useCallback((notice?: string) => {
    setSession(null);
    setCallerReview(undefined);
    setScreen(notice === undefined ? { kind: 'login' } : { kind: 'login', notice });
  }, []);

  // Boot: a staff token that survived a reload is checked with the hub; a 401
  // anywhere later (timeout, revoked, signed out elsewhere) returns to the PIN screen.
  useEffect(() => {
    let cancelled = false;
    if (deviceToken() !== undefined && staffToken() !== undefined) {
      restoreSession().then(
        (restored) => {
          if (cancelled) return;
          setSession(restored);
          void enter(restored);
        },
        (error: unknown) => {
          if (cancelled) return;
          // Backlog 3: no answer is not "ended". The PIN screen, under the hub-down notice;
          // nobody gets a session until the hub checks it.
          const noAnswer = error instanceof ApiError && (error.status === 0 || error.retryable);
          toLogin(noAnswer ? undefined : 'Your session ended. Sign in again.');
        },
      );
    }
    const off = onSignedOut((reason) => {
      toLogin(reason);
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [toLogin, enter]);

  // Shop id and name from the hub; refreshed on every sign-in.
  const sessionId = session?.sessionId;
  useEffect(() => {
    let cancelled = false;
    void fetchLocation().then((found) => {
      if (!cancelled && found !== undefined) setLocation(found);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // The published menu, loaded once per sign-in (the admin console publishes new
  // versions rarely) and kept on the device for the moments the hub is away.
  const loadMenu = useCallback(() => {
    setMenuError(undefined);
    getPublishedMenu().then(
      (published) => {
        setMenu(published.document);
        void storeRef.current?.saveMenu(published.document);
      },
      async (error: unknown) => {
        const cached = await storeRef.current?.loadMenu().catch(() => undefined);
        if (cached !== undefined) {
          setMenu(cached);
          toast.show({
            kind: 'info',
            title: 'Using the menu saved on this terminal',
            message: describeError(error),
            id: 'pos-menu-cached',
          });
          return;
        }
        const message = describeError(error);
        setMenuError(message);
        toast.show({ kind: 'error', title: 'Menu not loaded', message });
      },
    );
  }, []);
  useEffect(() => {
    if (sessionId !== undefined) loadMenu();
  }, [sessionId, loadMenu]);

  // After an item is marked sold out or back: fetch the menu again and swap it in only on
  // success. On failure the current menu and screen stay (loadMenu would fall back to an
  // older saved menu and show an error, which is wrong mid-order). It also runs on the live
  // menu feed (M8-T08c). Only the newest request may swap the menu in: two changes close
  // together must not leave the older answer on screen.
  const menuRequest = useRef(0);
  const refreshMenu = useCallback(() => {
    const request = ++menuRequest.current;
    getPublishedMenu().then(
      (published) => {
        if (request !== menuRequest.current) return;
        setMenu(published.document);
        void storeRef.current?.saveMenu(published.document);
      },
      () => undefined,
    );
  }, []);

  // What the hub confirmed during drains, newest per order. Shared by every run of the effect
  // below: a re-run joins the running drain, whose hooks are the first run's (A7-03).
  const confirmedRef = useRef(new Map<string, OrderSnapshot>());
  // Replay the outbox (M3-T13) whenever the hub answers a probe and something waits.
  useEffect(() => {
    if (drain === undefined || store === undefined || sessionId === undefined) return;
    if (hub === 'down' || queue.count === 0) return;
    let cancelled = false;
    const confirmed = confirmedRef.current;
    void drain({
      onSent: (entry, body) => {
        if (typeof body === 'object' && body !== null) {
          const answer = body as OrderSnapshot;
          const known = confirmed.get(entry.orderId);
          if (known === undefined || answer.revision >= known.revision)
            confirmed.set(entry.orderId, answer);
        }
        if (entry.kind === 'fire') {
          toast.show({
            kind: 'success',
            title: `Order ${snapshotOrderLabel(body as OrderSnapshot | undefined)} sent to the kitchen`,
          });
        }
      },
      onStuck: (_entry, error) => {
        toast.show({ kind: 'error', title: 'An order could not be sent', message: error.message });
      },
    }).then(async (report) => {
      if (cancelled) return;
      // A 401 already signed this person out (and cancelled this run); a 403 keeps them in.
      if (report.signInNeeded === true) {
        toast.show({
          kind: 'info',
          title: 'Orders on this terminal are waiting',
          // A change this person may not send (a manager queued it) waits alone; the hub's
          // own words say why. Other orders have already gone.
          message:
            report.waiting?.[0] !== undefined
              ? `${String(report.waiting.length)} ${report.waiting.length === 1 ? 'order waits' : 'orders wait'} for someone allowed to send ${report.waiting.length === 1 ? 'it' : 'them'}: ${report.waiting[0].message}`
              : 'They are sent when someone allowed to send them signs in.',
          id: 'pos-queue-sign-in',
        });
      }
      await refreshQueue();
      // The order on screen: take what the hub confirmed and count what still waits.
      const current = screenRef.current;
      if (current.kind !== 'order') return;
      const { order } = current;
      const touched =
        confirmed.has(order.id) ||
        report.sent.some((e) => e.orderId === order.id) ||
        report.stuck.some((e) => e.orderId === order.id);
      if (!touched) return;
      const remaining = (await store.list()).filter((e) => e.orderId === order.id);
      const latest = confirmed.get(order.id);
      confirmed.delete(order.id);
      const snapshot =
        latest !== undefined && latest.revision > (order.snapshot?.revision ?? 0)
          ? latest
          : order.snapshot;
      const next = reconcileOrder(order, snapshot, remaining);
      if (screenRef.current.kind === 'order' && screenRef.current.order.id === order.id) {
        showOrder(next);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [drain, store, sessionId, hub, probes, queue.count, refreshQueue, showOrder, toast]);

  // Live order feed (M3-T12): when another terminal moves the order on this
  // screen, refetch it. Skipped in unit tests, which script fetch only, unless they pass one.
  const locationId = location?.id;
  const openOrders = ordersFeed ?? (import.meta.env.MODE === 'test' ? undefined : openOrdersFeed);
  useEffect(() => {
    if (sessionId === undefined || locationId === undefined || openOrders === undefined) return;
    /**
     * The order on screen from the hub, when it is newer than the one shown. Changes still
     * waiting on this terminal are ahead of the hub: the order is left alone, and its next
     * change meets the "changed on another terminal" handling as before.
     */
    const refetchOpenOrder = () => {
      const current = screenRef.current;
      if (current.kind !== 'order' || current.order.queued > 0) return;
      if (current.order.snapshot === undefined) return; // the hub has not heard of it yet
      const { id } = current.order;
      void getOrder(id).then(
        (fresh) => {
          const latest = screenRef.current;
          if (
            latest.kind === 'order' &&
            latest.order.id === fresh.id &&
            latest.order.queued === 0 &&
            fresh.revision > (latest.order.snapshot?.revision ?? 0)
          ) {
            showOrder(localFromSnapshot(fresh, latest.order));
          }
        },
        () => {
          // The ticket may now be behind the hub: say so on it (job 6).
          const latest = screenRef.current;
          if (latest.kind === 'order' && latest.order.id === id) setHubMoved((n) => n + 1);
        },
      );
    };
    const feed = openOrders({
      locationId,
      onEvent: (_event, payload) => {
        setBoardVersion((v) => v + 1);
        // Only AI phone and web orders wait for a person; an event that names another channel
        // cannot move those counts. Today's hub names none, so every event counts.
        if (
          payload.channel === undefined ||
          payload.channel === 'AI_PHONE' ||
          payload.channel === 'WEB'
        )
          setDraftsVersion((v) => v + 1);
        const current = screenRef.current;
        if (current.kind !== 'order' || current.order.id !== payload.orderId) return;
        if (payload.revision <= (current.order.snapshot?.revision ?? 0)) return;
        refetchOpenOrder();
      },
      // A Wi-Fi blip or a hub restart: events may have been missed. Everything is asked again.
      onResync: () => {
        setBoardVersion((v) => v + 1);
        setDraftsVersion((v) => v + 1);
        refetchOpenOrder();
      },
    });
    return () => {
      feed.close();
    };
  }, [sessionId, locationId, showOrder, openOrders]);

  // Live menu (M8-T08c): a Publish or a sold-out tap on any terminal or the admin console
  // reaches this one within seconds. Only the menu offered for new picks changes; an open
  // order keeps its lines, and the hub prices it by its own menu version rules as before.
  const openMenu = menuFeed ?? (import.meta.env.MODE === 'test' ? undefined : openMenuFeed);
  useEffect(() => {
    if (sessionId === undefined || locationId === undefined || openMenu === undefined) return;
    const feed = openMenu({ locationId, onChanged: refreshMenu });
    return () => {
      feed.close();
    };
  }, [sessionId, locationId, openMenu, refreshMenu]);

  // Lock after the hub's idle timeout; the device stays paired and the open order stays saved.
  const lock = useCallback(() => {
    setStaffToken(undefined);
    toLogin('Locked after inactivity. Sign in again.');
  }, [toLogin]);
  useIdleTimeout(session?.idleTimeoutSeconds, lock);

  // Nobody signed in: only the sign-in screens show, whatever a late answer set (A7-02).
  const signedOut = session === null && !['login', 'pairing', 'checking'].includes(screen.kind);
  useEffect(() => {
    if (signedOut) setScreen({ kind: 'login' });
  }, [signedOut]);

  // My shifts opens from the header beside Sign out (the signed-in person's own things) on
  // every screen but an open order, and Back returns to the screen it was opened from.
  const shiftsBackRef = useRef<Screen>({ kind: 'home' });
  const canOpenMyShifts =
    session !== null &&
    ['home', 'board', 'drivers', 'dispatch', 'printing', 'cards'].includes(screen.kind);
  const closeMyShifts = useCallback(() => {
    setScreen(shiftsBackRef.current);
  }, []);

  const signOut = async () => {
    await logout().catch(() => undefined);
    // A waiting update installs now, from the sign-in screen (below).
    toLogin();
  };

  // Job 2 (w84): a new build on the hub. Nobody signed in: reload by itself. Someone signed
  // in: a quiet notice, and the reload waits for the next sign-out. Never while an order is
  // open or changes wait on this terminal.
  const newBuild = useNewBuild({ hub });
  const update: UpdateSituation = {
    ready: newBuild,
    signedIn: session !== null && !['login', 'pairing', 'checking'].includes(screen.kind),
    orderOpen: screen.kind === 'order',
    queued: queue.count,
    memoryOnly,
  };
  const updateNow = updateAction(update);
  const reloadRef = useRef(reloadPage);
  reloadRef.current = reloadPage;
  useEffect(() => {
    if (updateNow === 'reload') reloadRef.current();
  }, [updateNow]);

  // Job 4 (w84): what "Remove from this terminal" would lose, named before it is pressed.
  const lostOrder = (orderId: string): LostOrder | undefined => {
    const waiting = queue.orders[orderId];
    const shown = screen.kind === 'order' && screen.order.id === orderId ? screen.order : undefined;
    const takenAt = shown?.startedAt ?? waiting?.firstAt;
    if (takenAt === undefined) return undefined;
    const items = shown?.cart.lines.map((line) => {
      const name = menu?.items.find((item) => item.id === line.itemId)?.name ?? 'an item';
      return line.quantity > 1 ? `${String(line.quantity)} × ${name}` : name;
    });
    return { takenAt, changes: waiting?.changes ?? 0, ...(items ? { items } : {}) };
  };
  /**
   * Drops one order's waiting changes, then leaves the order on screen (when it is that one)
   * consistent with the hub, so the next change is not refused: the hub's copy when it has
   * one, else a fresh order of the same kind.
   */
  const removeQueuedOrder = async (orderId: string) => {
    const current = storeRef.current;
    if (current === undefined) return;
    await current.removeOrder(orderId);
    await refreshQueue();
    const shown = screenRef.current;
    if (shown.kind !== 'order' || shown.order.id !== orderId) return;
    const order = shown.order;
    const stillShown = () =>
      screenRef.current.kind === 'order' && screenRef.current.order.id === orderId;
    if (order.snapshot !== undefined) {
      try {
        const fresh = await getOrder(orderId);
        if (stillShown()) showOrder(localFromSnapshot(fresh, order));
        return;
      } catch (error) {
        if (isHubAway(error)) {
          // No answer: the hub's last word, nothing queued. A change made on it that turns
          // out to be behind meets the "changed on another terminal" reload.
          if (stillShown()) showOrder(localFromSnapshot(order.snapshot, order));
          return;
        }
        // The hub does not have it (or will not show it): a fresh order below.
        if (error instanceof ApiError && error.status === 401) return;
      }
    }
    if (!stillShown() || client === undefined) return;
    try {
      const fresh = await client.start(order.fulfillment);
      if (stillShown()) showOrder(fresh);
    } catch {
      if (stillShown()) leaveOrder(orderId);
    }
  };

  // F9 toggles the open orders board from the order-type screen (BLUEPRINT §13.4: every core action has a key).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'F9') return;
      if (document.querySelector('[role="dialog"], dialog[open]')) return;
      const current = screenRef.current;
      if (current.kind === 'home') {
        event.preventDefault();
        setScreen({ kind: 'board' });
      } else if (current.kind === 'board') {
        event.preventDefault();
        setScreen({ kind: 'home' });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const lights: StatusLightProps[] = [
    { id: 'hub', label: 'Hub', state: hub },
    // BLUEPRINT §5.2: the hub checks the internet; unknown while it has no answer yet.
    {
      id: 'internet',
      label: 'Internet',
      state: internet,
      ...(internet === 'down'
        ? {
            detail:
              location?.cardPayments === true
                ? 'Offline: cards unavailable, cash only'
                : 'Offline: ordering and the kitchen keep working',
          }
        : {}),
    },
    {
      id: 'printer',
      label: 'Printer',
      state: printerHealth.state,
      queued: printerHealth.queued,
      detail: printerHealth.message,
      ...(session?.permissions.includes('PRINT_MANAGE')
        ? {
            onPress: () => {
              setScreen({ kind: 'printing' });
            },
          }
        : {}),
    },
    // Only a hub that drives its own card reader has a Reader light. The shop charges cards
    // on its own card terminals (ADR-0014): no light, nothing to watch.
    ...(location?.cardPayments === true
      ? [
          {
            id: 'reader',
            label: 'Reader',
            state: readerLight.state,
            detail: session?.permissions.includes('PAYMENT_REVIEW')
              ? `${readerLight.detail}; press for card payments`
              : readerLight.detail,
            ...(session?.permissions.includes('PAYMENT_REVIEW')
              ? {
                  onPress: () => {
                    setScreen({ kind: 'cards' });
                  },
                }
              : {}),
          },
        ]
      : []),
  ];

  const starting = (
    <p className="pos-centered" role="status">
      Starting…
    </p>
  );
  // Job 5 (w84): the terminal's own storage did not open; say so instead of "Starting…".
  const startingOrStoreProblem =
    storeFailed && store === undefined ? (
      <div className="pos-storage-problem" role="alert">
        <p className="pos-banner pos-banner-error">
          This terminal could not open the storage it keeps orders in.
        </p>
        <p>
          You can carry on without it while the hub answers, but if the hub goes away, orders taken
          here cannot be kept.
        </p>
        <div className="pos-storage-problem-actions">
          <Button variant="primary" onClick={retryStore}>
            Try again
          </Button>
          <Button variant="secondary" onClick={carryOnInMemory}>
            Carry on without saving on this terminal
          </Button>
        </div>
      </div>
    ) : (
      starting
    );

  const builderElement =
    builder !== null &&
    builderOrderId !== undefined &&
    menu !== undefined &&
    screen.kind === 'order' ? (
      <PizzaBuilder
        key={builder.key}
        embedded
        chooseSizeFirst
        menu={menu}
        item={builder.item}
        initialQuantity={builder.quantity}
        allowIncompleteDelivery={screen.order.fulfillment.type === 'DELIVERY'}
        {...(builder.initial === undefined ? {} : { initial: builder.initial })}
        quote={(line) =>
          quoteCart(
            { lines: [line], couponCodes: [], declinedComplimentary: [] },
            screen.order.fulfillment.type,
          )
        }
        onPreview={setPizzaPreview}
        finishRef={finishBuilderRef}
        lockedTo={builder.lock}
        onDone={(line) => {
          closeBuilder(line);
        }}
        onCancel={() => {
          closeBuilder(undefined);
        }}
        {...(builder.edit === undefined
          ? {}
          : {
              onRemove: () => {
                const { edit } = builder;
                // Closed as cancelled first, so the line is never both changed and removed.
                closeBuilder(undefined);
                edit?.onRemove();
              },
            })}
      />
    ) : undefined;

  // Backlog 3: opened with the hub down (a reboot or a reload during an outage): what this
  // terminal holds, above the sign-in.
  const hubDownStart =
    hub === 'down' ? (
      <HubDownStart
        waitingOrders={store === undefined ? undefined : Object.keys(queue.orders).length}
      />
    ) : undefined;

  const loginBody = (notice: string | undefined) => (
    <>
      {hubDownStart}
      <LoginScreen
        notice={notice}
        onSignedIn={(signedIn) => {
          setSession(signedIn);
          void enter(signedIn);
        }}
      />
    </>
  );

  let body;
  switch (screen.kind) {
    case 'checking':
      body = (
        <>
          {hubDownStart}
          <p className="pos-centered" role="status">
            Checking your session…
          </p>
        </>
      );
      break;
    case 'pairing':
      body = (
        <PairingScreen
          linkCode={screen.linkCode}
          onPaired={() => {
            setScreen({ kind: 'login' });
          }}
        />
      );
      break;
    case 'login':
      body = loginBody(screen.notice);
      break;
    case 'home':
      body =
        client === undefined ? (
          startingOrStoreProblem
        ) : (
          <>
            {aiWaiting > 0 && (
              <p className="pos-banner pos-banner-info pos-ai-waiting" role="status">
                {aiWaiting === 1
                  ? '1 AI phone order is waiting for a check.'
                  : `${String(aiWaiting)} AI phone orders are waiting for a check.`}{' '}
                <Button
                  variant="secondary"
                  onClick={() => {
                    setScreen({ kind: 'board', filter: 'AI' });
                  }}
                >
                  Open AI orders
                </Button>
              </p>
            )}
            {webWaiting > 0 && (
              <p className="pos-banner pos-banner-info pos-ai-waiting" role="status">
                {webWaiting === 1
                  ? '1 web order is waiting to be accepted.'
                  : `${String(webWaiting)} web orders are waiting to be accepted.`}{' '}
                <Button
                  variant="secondary"
                  onClick={() => {
                    setScreen({ kind: 'board', filter: 'WEB' });
                  }}
                >
                  Open web orders
                </Button>
              </p>
            )}
            {location?.onlineOrdering === true && (
              <OnlineOrderingSwitch
                compact
                canChange={session?.permissions.includes('ORDER_EDIT') === true}
              />
            )}
            <ArrivalSoundSwitch />
            <HomeScreen
              client={client}
              permissions={session?.permissions ?? []}
              onStarted={(order, typeChosen) => {
                // "Take an order" opens on the pizzas with no type asked (Q-67).
                startCategoryRef.current = typeChosen ? undefined : pizzaGroupId;
                if (!typeChosen) typeUnchosen.current.add(order.id);
                showOrder(order, { kind: 'home' });
              }}
              onOpenBoard={() => {
                setScreen({ kind: 'board' });
              }}
              aiWaiting={aiWaiting}
              onOpenAiOrders={() => {
                setScreen({ kind: 'board', filter: 'AI' });
              }}
              onOpenMyShifts={
                canOpenMyShifts
                  ? () => {
                      shiftsBackRef.current = screen;
                      setScreen({ kind: 'myShifts' });
                    }
                  : undefined
              }
              register={
                registerDrawer.ready ? (
                  <NoSaleButton onUnavailable={registerDrawer.refresh} />
                ) : undefined
              }
              onOpenPrinting={
                session?.permissions.includes('PRINT_MANAGE')
                  ? () => {
                      setScreen({ kind: 'printing' });
                    }
                  : undefined
              }
              onOpenDrivers={
                session?.permissions.includes('DELIVERY_DISPATCH')
                  ? () => {
                      setScreen({ kind: 'drivers' });
                    }
                  : undefined
              }
              onOpenDispatch={
                session &&
                ['DELIVERY_DISPATCH', 'DELIVERY_RUN_MANAGE', 'CUSTOMER_VIEW'].every((permission) =>
                  session.permissions.includes(
                    permission as 'DELIVERY_DISPATCH' | 'DELIVERY_RUN_MANAGE' | 'CUSTOMER_VIEW',
                  ),
                )
                  ? () => {
                      setScreen({ kind: 'dispatch' });
                    }
                  : undefined
              }
            />
          </>
        );
      break;
    case 'dispatch':
      body =
        session &&
        location &&
        session.permissions.includes('DELIVERY_DISPATCH') &&
        session.permissions.includes('DELIVERY_RUN_MANAGE') &&
        session.permissions.includes('CUSTOMER_VIEW') ? (
          <DispatchBoard
            key={session.sessionId}
            employeeId={session.employee.id}
            deviceId={session.deviceId}
            locationId={location.id}
            cashAccess={
              session.permissions.includes('CASH_COLLECT')
                ? session.permissions.includes('CASH_MANAGE')
                  ? 'MANAGE'
                  : 'OWN'
                : 'NONE'
            }
            onBack={() => {
              setScreen({ kind: 'home' });
            }}
          />
        ) : (
          starting
        );
      break;
    case 'drivers':
      body =
        session && location && session.permissions.includes('DELIVERY_DISPATCH') ? (
          <DriverShifts
            key={session.sessionId}
            employeeId={session.employee.id}
            deviceId={session.deviceId}
            locationId={location.id}
            canManage={session.permissions.includes('DRIVER_SHIFT_MANAGE')}
            cashAccess={
              session.permissions.includes('CASH_COLLECT')
                ? session.permissions.includes('CASH_MANAGE')
                  ? 'MANAGE'
                  : 'OWN'
                : 'NONE'
            }
            onBack={
              session.permissions.includes('ORDER_CREATE')
                ? () => {
                    setScreen({ kind: 'home' });
                  }
                : undefined
            }
          />
        ) : (
          starting
        );
      break;
    case 'myShifts':
      body = session ? <MyShifts key={session.sessionId} onBack={closeMyShifts} /> : starting;
      break;
    case 'printing':
      body = session ? (
        <PrintManager
          employeeId={session.employee.id}
          onBack={() => {
            setScreen({ kind: 'home' });
          }}
        />
      ) : (
        starting
      );
      break;
    case 'cards':
      body = session ? (
        <CardAttention
          onBack={() => {
            setScreen({ kind: 'home' });
          }}
        />
      ) : (
        starting
      );
      break;
    case 'board':
      body = (
        <OrdersBoard
          key={screen.filter ?? 'default'}
          refreshKey={boardVersion}
          initialFilter={screen.filter}
          canSeePayments={
            location?.cardPayments !== true &&
            session?.permissions.includes('PAYMENT_RECORD') === true
          }
          canRefund={session?.permissions.includes('REFUND') === true}
          onlineOrdering={location?.onlineOrdering === true}
          canPauseOnline={session?.permissions.includes('ORDER_EDIT') === true}
          canSwitchWebDelivery={session?.permissions.includes('DELIVERY_RUN_MANAGE') === true}
          permissions={session?.permissions}
          takenPayments={takenPayments.taken}
          onOpenOrder={(order, filter, how) => {
            showOrder(order, { kind: 'board', filter }, how);
          }}
          onBack={() => {
            setScreen({ kind: 'home' });
          }}
        />
      );
      break;
    case 'order': {
      if (client === undefined) {
        body = startingOrStoreProblem;
        break;
      }
      if (menu === undefined) {
        body =
          menuError === undefined ? (
            <p className="pos-centered" role="status">
              Loading the menu…
            </p>
          ) : (
            <div className="pos-centered" role="alert">
              <p>The menu could not be loaded: {menuError}</p>
              <Button onClick={loadMenu}>Try again</Button>
            </div>
          );
        break;
      }
      const shownId = screen.order.id;
      body = (
        <OrderEntryScreen
          key={screen.order.id}
          order={screen.order}
          payOnOpen={screen.pay === true}
          menu={menu}
          hubAway={hub === 'down'}
          hubAnswered={hub === 'ok' ? probes : undefined}
          hubMoved={hubMoved}
          client={client}
          initialCategoryId={startCategoryRef.current}
          sp1
          builder={builderElement}
          draftLine={pizzaPreview}
          onCancelBuilder={() => {
            closeBuilder(undefined);
          }}
          onFinishBuilder={() => finishBuilderRef.current?.() ?? false}
          buildPizza={buildPizza}
          callerReview={callerReview}
          canPayByCard={
            location?.cardPayments === true &&
            session?.permissions.includes('CARD_COLLECT') === true
          }
          canRecordPayment={session?.permissions.includes('PAYMENT_RECORD') === true}
          canRefundPayment={session?.permissions.includes('REFUND') === true}
          // Q-80: managers mark sold out themselves; a cashier's terminal gets the sheet too,
          // and the hub asks for a manager's PIN there.
          canSetSoldOut={
            session?.permissions.includes('MENU_PUBLISH') === true ||
            session?.permissions.includes('ORDER_CREATE') === true
          }
          onMenuChanged={refreshMenu}
          cardsOffline={cardsOffline}
          onCallerReviewed={() => {
            setCallerReview(undefined);
          }}
          customerAccess={
            session?.permissions.includes('CUSTOMER_VIEW')
              ? {
                  employeeId: session.employee.id,
                  deviceId: session.deviceId,
                  canEdit: session.permissions.includes('CUSTOMER_EDIT'),
                }
              : undefined
          }
          onOrderChanged={showOrder}
          onSent={() => {
            leaveOrder(shownId);
            void refreshQueue();
          }}
          onPaymentTaken={(taken) => {
            takenPayments.note({
              ...taken,
              takenAt: new Date().toISOString(),
              takenBy: session?.employee.displayName ?? '',
            });
          }}
          onDone={() => {
            leaveOrder(shownId);
          }}
          onDiscarded={() => {
            leaveOrder(shownId);
            void refreshQueue();
          }}
          // Note 11: an order picked from On hold opens here, in place of this one.
          onOpenOrder={(next) => {
            showOrder(next);
          }}
          askOrderType={typeUnchosen.current.has(screen.order.id)}
          onOrderTypeChosen={() => {
            typeUnchosen.current.delete(screen.order.id);
          }}
        />
      );
      break;
    }
  }
  // Nothing signed-in renders without a session, whatever the screen state says (A7-02).
  if (signedOut) body = loginBody(undefined);

  return (
    <div className="pos-app ui-app">
      <StatusHeader
        logo={<img className="pos-logo" src={logoUrl} alt="Cassidy's Pizza" />}
        locationName={location?.name ?? DEFAULT_LOCATION_NAME}
        employeeName={session?.employee.displayName ?? null}
        title={screenTitle(signedOut ? { kind: 'login' } : screen)}
        lights={lights}
      >
        {session !== null && !['login', 'checking', 'pairing'].includes(screen.kind) && (
          <ArrivalMarkers
            web={location?.onlineOrdering === true ? webWatch : undefined}
            ai={aiWatch}
            openOrderId={screen.kind === 'order' ? screen.order.id : undefined}
            canOpen={screen.kind !== 'order'}
            onOpen={(channel) => {
              setScreen({ kind: 'board', filter: channel === 'WEB' ? 'WEB' : 'AI' });
            }}
          />
        )}
        {session !== null && screen.kind !== 'board' && screen.kind !== 'login' && (
          <Button
            variant="ghost"
            shortcut="F9"
            onClick={() => {
              setScreen({ kind: 'board' });
            }}
          >
            Orders
          </Button>
        )}
        {/* On the main menu, My shifts is one of its tiles. */}
        {canOpenMyShifts && screen.kind !== 'home' && (
          <Button
            variant="ghost"
            onClick={() => {
              shiftsBackRef.current = screen;
              setScreen({ kind: 'myShifts' });
            }}
          >
            My shifts
          </Button>
        )}
        {session !== null && (
          <Button
            variant="ghost"
            onClick={() => {
              void signOut();
            }}
          >
            Sign out
          </Button>
        )}
      </StatusHeader>
      {session && cardsOffline && (
        <div className="pos-printer-alert" role="alert">
          Internet offline: cards unavailable, cash only.
        </div>
      )}
      {session && ['down', 'degraded'].includes(printerHealth.state) && (
        <PrinterAlert
          message={printerHealth.message}
          onOpenPrinting={
            session.permissions.includes('PRINT_MANAGE')
              ? () => {
                  setScreen({ kind: 'printing' });
                }
              : undefined
          }
        />
      )}
      {memoryOnly && (
        <p className="pos-banner pos-banner-warning pos-memory-only" role="status">
          Not saving on this terminal. If the hub goes away, orders taken here cannot be kept.
          Restart the terminal when you can.
        </p>
      )}
      {session !== null && update.ready && updateNow === 'notice' && (
        <div className="pos-banner pos-banner-info pos-update-ready" role="status">
          <p className="pos-update-ready-text">
            An update is ready. It installs when you sign out.
          </p>
          <Button
            variant="secondary"
            disabled={!canUpdateNow(update)}
            onClick={() => {
              if (canUpdateNow(update)) reloadPage();
            }}
          >
            Update now
          </Button>
        </div>
      )}
      {session !== null && (
        <QueueBanner
          hub={hub}
          count={queue.count}
          stuck={queue.stuck}
          refusedCount={queue.refused}
          describeOrder={lostOrder}
          onRemoveOrder={(orderId) => {
            void removeQueuedOrder(orderId);
          }}
        />
      )}
      {session !== null && (
        <TakenPaymentsBanner
          taken={takenPayments.taken}
          waitingOrderIds={waitingOrderIds}
          refusedOrderIds={refusedOrderIds}
          hubViews={takenPayments.hubViews}
          onOpen={(orderId) => {
            getOrder(orderId).then(
              (snapshot) => {
                showOrder(localFromSnapshot(snapshot), { kind: 'home' });
              },
              (error: unknown) => {
                toast.show({
                  kind: 'error',
                  title: 'Could not open the order',
                  message: describeError(error),
                });
              },
            );
          }}
          onRemove={takenPayments.remove}
        />
      )}
      {session?.permissions.includes('CUSTOMER_VIEW') && location && (
        <CallerInbox
          key={session.sessionId}
          locationId={location.id}
          // The builder sits beside the ticket now: only a pizza in progress holds the inbox.
          disabled={pizzaPreview !== null}
          quietWhenEmpty={screen.kind === 'order'}
          onChoose={
            screen.kind === 'order' &&
            pizzaPreview === null &&
            session.permissions.includes('ORDER_EDIT')
              ? (choice) => {
                  setCallerReview({
                    ...choice,
                    orderId: screen.order.id,
                    nonce: crypto.randomUUID(),
                  });
                }
              : undefined
          }
        />
      )}
      <main className="pos-main">{body}</main>
    </div>
  );
}
