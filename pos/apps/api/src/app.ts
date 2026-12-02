import { CustomerMessageShopSchema, TopicSchema, TOPIC_PREFIXES } from '@cassidys/contracts';
import {
  MenuStore,
  CustomerStore,
  PgGeocodeCache,
  OrderStore,
  HubLease,
  OutboxQueue,
  OutboxWorker,
  IntegrationKeyStore,
  privacySweep,
  StaffStore,
  AiOrderRequestStore,
  businessDayClosed,
  CustomerMessageStore,
  readCustomerMessageSettings,
  SupportIncidentStore,
  type Db,
} from '@cassidys/database';
import {
  systemClock,
  systemIdGen,
  type Clock,
  type IdGen,
  type Geocoder,
  type AddressSuggester,
  type MessageProvider,
} from '@cassidys/domain';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { AppConfig } from './config';
import { ApiError, type ApiErrorBody } from './errors';
import { ABORTED_REQUEST_MESSAGE, abortedRequestLog } from './request-abort';
import { classifyError } from './error-mapping';
import { OutboxPump } from './outbox/worker';
import { runOutboxRetention } from './outbox/retention';
import {
  installIdempotency,
  MemoryIdempotencyStore,
  PgIdempotencyStore,
  type IdempotencyStore,
} from './idempotency';
import { loggerOptions } from './logging';
import { MemoryMenuSource, PgMenuSource, type MenuSource } from './menu/source';
import { healthRoutes } from './routes/health';
import { adminMenuRoutes } from './routes/admin-menu';
import { adminRecipesRoutes } from './routes/admin-recipes';
import { ordersRoutes } from './routes/orders';
import { printingRoutes } from './routes/printing';
import { customerRoutes } from './routes/customers';
import { callerIdRoutes } from './routes/caller-id';
import { supportRoutes } from './routes/support';
import { driverShiftRoutes } from './routes/driver-shifts';
import { dispatchRoutes } from './routes/dispatch';
import { dispatchPlanRoutes } from './routes/dispatch-plan';
import { cashRoutes } from './routes/cash';
import { tenderRoutes } from './routes/tenders';
import { registerRoutes } from './routes/register';
import { paymentReminderRoutes } from './routes/payment-reminders';
import {
  onlineDeliveryOn,
  onlineOrderingPaused,
  onlineOrderingRoutes,
} from './routes/online-ordering';
import { OnlineIntake, type IntakeTexts, type OrderingClient } from './online/intake';
import { CustomerMessages, CustomerMessageSender } from './messages';
import { messageProviderFor } from './messages/provider';
import { httpAiRelayClient, httpOrderingClient, intakeOrders, IntakeLoop } from './online/client';
import { AI_RELAY_LEASE, AiRelayIntake, aiRelayHub, type AiRelayClient } from './online/ai-intake';
import { businessDayRoutes } from './routes/business-days';
import { cardRoutes } from './routes/card';
import { cardRefundRoutes } from './routes/card-refunds';
import { geocodingRoutes } from './routes/geocoding';
import { addressSuggestRoutes } from './routes/address-suggest';
import { mapConfigRoutes } from './routes/map-config';
import { addressLookupFor, checkAddressLookups } from './customers/address-lookup';
import { orderHistoryRoutes } from './routes/order-history';
import { reportRoutes } from './routes/reports';
import { timeClockRoutes } from './routes/time-clock';
import { deliveryRoutes } from './routes/delivery';
import { kitchenRoutes } from './routes/kitchen';
import { authRoutes } from './routes/auth';
import { devicesRoutes } from './routes/devices';
import { staffRoutes } from './routes/staff';
import { AuthService, installAuth } from './auth';
import { firstOrderCheck } from './orders/first-order';
import { OrderService } from './orders/service';
import { sharedDeliveryLocator } from './customers/geocoding';
import { scheduledFireHandler } from './orders/scheduled';
import { menuRoutes } from './routes/menu';
import { integrationRoutes } from './routes/integrations';
import { aiOrderRoutes } from './routes/ai-orders';
import { quoteRoutes } from './routes/quote';
import { RealtimeHub } from './ws/hub';
import { cardPayments, type CardPayments, type TransportFactory } from './payments/card';
import { CheckoutRecoveryScheduler } from './payments/recovery';
import { realtimePlugin, ticketAuthenticator } from './ws/plugin';
import { InternetMonitor } from './health/internet';
import { readFileSync } from 'node:fs';
import { appRoutes } from './routes/apps';
import { routeSuggestionRoutes } from './routes/route-suggestions';
import { shiftPlanRoutes } from './routes/shift-plan';
import { settlementRoutes } from './routes/settlements';
import { aiTranscriptRoutes } from './routes/ai-transcripts';
import { loyaltyRoutes } from './routes/loyalty';
import { customerCreditRoutes } from './routes/customer-credits';
import { staffingSuggestionRoutes } from './routes/staffing-suggestions';
import { storeSettingsRoutes } from './routes/store-settings';
import { tipsReportRoutes } from './routes/tips-report';
import { reportTrendRoutes } from './routes/report-trend';
import { reportOperationsRoutes } from './routes/report-operations';
import { reportServiceRoutes } from './routes/report-service';
import { reportCustomersRoutes } from './routes/report-customers';
import { reportSummaryRoutes } from './routes/report-summary';
import { reportDeliveryRoutes } from './routes/report-delivery';
import { reportExceptionsRoutes } from './routes/report-exceptions';
import { reportLaborRoutes } from './routes/report-labor';
import { reportUsageRoutes } from './routes/report-usage';
import { reportOverviewRoutes } from './routes/report-overview';
import { reportDrillRoutes } from './routes/report-drill';
import { reportHourlyRoutes } from './routes/report-hourly';
import { itemAvailabilityRoutes } from './routes/item-availability';
import { auditRoutes } from './routes/audit';

export interface AppDeps {
  config: AppConfig;
  /** Disabled until provider/storage/privacy/spending decisions are reviewed (M5-T03). */
  geocoder?: Geocoder;
  /** Address suggestions while typing (wave 11): none until the owner picks a service (Q-34). */
  addressSuggester?: AddressSuggester;
  /** Hub database. Optional only so the skeleton and unit tests can run without Postgres. */
  db?: Db;
  /**
   * Wave R1 (C4): the reports' own small pool (`REPORT_DB_POOL`), so a long report cannot use
   * up the connections the till needs. Defaults to `db` (tests, a hub started without it).
   */
  reportDb?: Db;
  /** Where menus come from; defaults to Postgres when `db` is given. Tests inject MemoryMenuSource. */
  menuSource?: MenuSource;
  /** Defaults to PgIdempotencyStore when `db` is given, else an in-memory store (never in production). */
  idempotencyStore?: IdempotencyStore;
  /** Realtime hub tuning (replay buffer size, heartbeat). */
  realtime?: { bufferSize?: number; heartbeatMs?: number };
  /** In-process outbox pump (needs `db`): forwards committed outbox events to the realtime hub. */
  outbox?: { enabled?: boolean; pollMs?: number };
  /** Time source (BLUEPRINT §7.1). Tests pass a FakeClock; production uses the system clock. */
  clock?: Clock;
  /** ID source for generated request IDs (UUIDv7 in production). */
  idGen?: IdGen;
  /** The built apps the hub serves (APPS_ROOT): source maps off on a production hub by default. */
  apps?: { sourceMaps?: boolean };
  /** Card payments (CARD_PAYMENTS=sandbox): tests replace the Stripe transport, never the gateway. */
  payments?: { transport?: TransportFactory; recovery?: { enabled?: boolean } };
  /** Online ordering (M8-T02): tests hand in the ordering service and run passes by hand. */
  online?: { client?: OrderingClient; loop?: boolean };
  /**
   * AI phone orders through the ordering service (M7-T13): tests hand in the service and its
   * waits. `loop: false` builds the intake without starting it.
   */
  aiRelay?: {
    client?: AiRelayClient;
    loop?: boolean;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    holdSeconds?: number;
    minPullMs?: number;
    standbyMs?: number;
  };
  /**
   * Order texts (M8-T07b): tests hand in a provider and run the sender by hand. Ignored on a
   * production hub, which has no provider until the owner chooses one.
   */
  messages?: { provider?: MessageProvider | null; loop?: boolean };
  /** Automatic delivery assignment: the planner's timer (15 s; off in tests unless set). */
  dispatchPlanner?: { intervalMs?: number };
  /**
   * N-9: the start-up check of address lookups (log warnings, a Support incident). On unless
   * NODE_ENV is test, where a test turns it on.
   */
  addressLookupCheck?: boolean;
}

/**
 * Wave R1 (C4): the reports' pool. Two connections, so a 366-day report at the Friday rush
 * waits for its own pool instead of taking one of the till's ten; each statement is cancelled
 * after 15 seconds (the report answers with an error, the counter is untouched).
 */
export const REPORT_DB_POOL = {
  max: 2,
  statementTimeoutMillis: 15_000,
  // A tab asks for up to three reports at once: the third waits for one of the two
  // connections instead of failing after the hub's usual 5 s (review, 2026-11-29).
  connectionTimeoutMillis: 30_000,
  applicationName: 'cassidys-hub-reports',
} as const;

const REQUEST_ID_HEADER = 'x-request-id';
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** Build the hub API without starting it (used by tests via `app.inject`). */
export function buildApp(deps: AppDeps): FastifyInstance {
  const { config } = deps;
  const clock = deps.clock ?? systemClock;
  const idGen = deps.idGen ?? systemIdGen;
  const startedAt = clock.now();
  // Wave 12 (ADR-0016): Mapbox lookups from the settings; a test's own fakes win.
  const lookup = addressLookupFor(config);
  const geocoder = deps.geocoder ?? lookup.geocoder;
  const addressSuggester = deps.addressSuggester ?? lookup.suggester;

  const app = Fastify({
    ...httpsOptions(config),
    logger: loggerOptions(config),
    requestIdHeader: false,
    genReqId: (req) => {
      const incoming = req.headers[REQUEST_ID_HEADER];
      const value = Array.isArray(incoming) ? incoming[0] : incoming;
      return value !== undefined && SAFE_REQUEST_ID.test(value) ? value : idGen.next();
    },
    logController: new LogController({
      requestIdLogLabel: 'requestId',
      disableRequestLogging: config.NODE_ENV === 'test',
    }),
  });

  const realtime = new RealtimeHub({
    clock,
    idGen,
    ...(deps.realtime?.bufferSize === undefined ? {} : { bufferSize: deps.realtime.bufferSize }),
  });

  const idempotencyStore =
    deps.idempotencyStore ??
    (deps.db === undefined ? new MemoryIdempotencyStore() : new PgIdempotencyStore(deps.db));
  if (config.NODE_ENV === 'production' && idempotencyStore instanceof MemoryIdempotencyStore) {
    throw new Error(
      'Refusing to start in production without a database-backed idempotency store (BLUEPRINT §4 principle 9)',
    );
  }

  // Durable path for realtime events (BLUEPRINT §4 principle 6): business code writes
  // outbox rows in its transaction; this pump publishes them to connected screens after
  // commit. Topics that are not realtime topics are left for the worker service.
  const outbox = deps.db === undefined ? undefined : new OutboxQueue(deps.db);
  // R-09: one hub process pumps at a time. A starting hub takes the lease over (an older
  // process may be a stale one left running); the older one waits, and resumes only if the
  // newer one stops renewing.
  const pumpId = `api-${idGen.next()}`;
  const pumpLease =
    deps.db === undefined ? undefined : new HubLease(deps.db, 'outbox-pump', pumpId, clock);
  let leaseCheckedAt = 0;
  let holdsLease = false;
  let leaseFailed = false;
  const pumpGate = async (): Promise<boolean> => {
    if (pumpLease === undefined) return true;
    const t = Date.now();
    if (t - leaseCheckedAt >= 2000) {
      leaseCheckedAt = t;
      const was = holdsLease;
      // A lease that cannot be read (a hub started before its migration) must not stop
      // screen updates: pump, and say why once.
      holdsLease = await pumpLease.holds().catch((error: unknown) => {
        if (!leaseFailed) app.log.error({ err: error }, 'pump lease unreadable; pumping anyway');
        leaseFailed = true;
        return true;
      });
      if (was && !holdsLease)
        app.log.warn(
          'Another hub process now sends screen updates and timed orders; this one waits',
        );
    }
    return holdsLease;
  };
  // The database package's worker handles each batch; the hub's own loop polls it, logging
  // through the app logger and backing off while the database is away (wave 24).
  const outboxPump =
    outbox === undefined || deps.outbox?.enabled === false
      ? undefined
      : new OutboxPump({
          worker: new OutboxWorker({
            queue: outbox,
            clock,
            workerId: pumpId,
            gate: pumpGate,
            onError: ({ event, error, outcome }) => {
              app.log.error(
                { err: error, eventId: event.id, topic: event.topic, outcome },
                'outbox',
              );
            },
          }),
          clock,
          log: app.log,
          pollMs: deps.outbox?.pollMs ?? 250,
        });
  if (outboxPump !== undefined) {
    const toRealtime = (event: {
      id: string;
      topic: string;
      eventType: string;
      payload: unknown;
    }): void => {
      const topic = TopicSchema.parse(event.topic);
      // The event id makes a re-delivery after a crash a no-op for terminals (R-15).
      realtime.publish(topic, event.eventType, event.payload, event.id);
    };
    for (const prefix of TOPIC_PREFIXES) {
      outboxPump.register(prefix, toRealtime);
    }
    outboxPump.register(
      'schedule',
      scheduledFireHandler(
        () => app.orders,
        clock,
        () => app.locationId,
      ),
    );
    app.addHook('onClose', async () => {
      await outboxPump.stop();
    });
  }

  // Without a database (unit tests, first boot of a skeleton) an empty in-memory source
  // answers 503 MENU_NOT_PUBLISHED; production always has Postgres.
  const menuSource =
    deps.menuSource ??
    (deps.db === undefined ? new MemoryMenuSource() : new PgMenuSource(deps.db, clock, idGen));
  if (config.NODE_ENV === 'production' && menuSource instanceof MemoryMenuSource) {
    throw new Error('Refusing to start in production without a database-backed menu source');
  }

  app.decorate('config', config);
  app.decorate('clock', clock);
  app.decorate('startedAt', startedAt);
  app.decorate('realtime', realtime);
  app.decorate('db', deps.db);
  app.decorate('reportDb', deps.reportDb ?? deps.db);
  app.decorate('outbox', outbox);
  app.decorate('outboxPump', outboxPump);
  app.decorate('menuSource', menuSource);
  app.decorate(
    'menuStore',
    deps.db === undefined ? undefined : new MenuStore(deps.db, clock, idGen),
  );
  app.decorate('idGen', idGen);
  app.decorate(
    'orders',
    deps.db === undefined
      ? undefined
      : new OrderService({
          store: new OrderStore(deps.db, clock, idGen, {
            scheduleLeadMinutes: config.SCHEDULE_PREP_LEAD_MINUTES,
            // A live hub never sends food nowhere (R-01); development keeps working unset up.
            requireKitchenStation: config.NODE_ENV === 'production',
          }),
          menuSource,
          customers: new CustomerStore(deps.db, clock, idGen),
          // The hub, not the request, says whether this is a customer's first order (A1-08).
          isFirstOrder: firstOrderCheck(deps.db, () => app.locationId),
          // Q-67: on unless the shop's settings say `orderRules.requireCustomer: false`.
          orderRules: async () => {
            const row = await deps.db
              ?.selectFrom('locations')
              .select('settings')
              .where('id', '=', app.locationId)
              .executeTakeFirst();
            const rules: unknown = row?.settings['orderRules'];
            const off =
              typeof rules === 'object' &&
              rules !== null &&
              (rules as { requireCustomer?: unknown }).requireCustomer === false;
            return { requireCustomer: !off };
          },
          // N-9 (review B3): one service for every order save, so its in-flight guard spans
          // two terminals saving the same new address at once.
          locateDelivery: sharedDeliveryLocator({
            clock,
            provider: geocoder,
            locationId: () => app.locationId,
            cacheFor: (locationId) => {
              if (!deps.db) throw new Error('Delivery cache requires the hub database');
              return new PgGeocodeCache(deps.db, locationId);
            },
          }),
          clock,
          idGen,
          get locationId() {
            return app.locationId;
          },
          get location() {
            return app.location;
          },
          numbering: config.ORDER_NUMBERING,
          promisePolicy: {
            baseMinutes: {
              PICKUP: config.PROMISE_PICKUP_MINUTES,
              DELIVERY: config.PROMISE_DELIVERY_MINUTES,
              DINE_IN: config.PROMISE_DINE_IN_MINUTES,
              CATERING: config.PROMISE_CATERING_MINUTES,
            },
            minutesPerOpenOrder: config.PROMISE_LOAD_MINUTES_PER_ORDER,
            maxLoadMinutes: config.PROMISE_MAX_LOAD_MINUTES,
          },
        }),
  );
  app.decorate(
    'auth',
    deps.db === undefined
      ? undefined
      : new AuthService({
          store: new StaffStore(deps.db),
          integrationKeys: new IntegrationKeyStore(deps.db),
          clock,
          idGen,
          get locationId() {
            return app.locationId;
          },
          policy: {
            idleSeconds: config.SESSION_IDLE_SECONDS,
            driverPhoneIdleSeconds: config.SESSION_IDLE_SECONDS_DRIVER_PHONE,
            kitchenScreenIdleSeconds: config.SESSION_IDLE_SECONDS_KITCHEN_SCREEN,
            maxSeconds: config.SESSION_MAX_SECONDS,
            pinMaxFailures: config.PIN_MAX_FAILURES,
            pinLockoutSeconds: config.PIN_LOCKOUT_SECONDS,
            overrideSeconds: config.OVERRIDE_TTL_SECONDS,
            pairingSeconds: config.PAIRING_CODE_TTL_SECONDS,
            wsTicketSeconds: 60,
          },
        }),
  );
  // LOCATION_ID is the location's slug; with a database it resolves to the row id on startup.
  app.decorate('locationId', config.LOCATION_ID);
  app.decorate('location', {
    name: config.LOCATION_ID,
    timeZone: 'America/Los_Angeles',
    businessDayCutoff: '04:00',
  });
  if (deps.db !== undefined) {
    const db = deps.db;
    app.addHook('onReady', async () => {
      const row = await db
        .selectFrom('locations')
        .select(['id', 'name', 'timezone', 'business_day_cutoff'])
        .where('slug', '=', config.LOCATION_ID)
        .executeTakeFirst();
      if (row === undefined) {
        throw new Error(
          `no location with slug "${config.LOCATION_ID}" in the database; run pnpm hub:setup location (pnpm db:seed on a development PC)`,
        );
      }
      app.locationId = row.id;
      app.location = {
        name: row.name,
        timeZone: row.timezone,
        businessDayCutoff: row.business_day_cutoff.slice(0, 5),
      };
      await app.orders?.reconcileSchedules();
    });
  }
  // N-9 (review A2, B5): say at start-up when delivery cannot be priced (the area needs stored
  // positions and the hub has no stored lookup) and when the paid lookup key is the map's key.
  // After the location hook above, so the menu and the Support list are this shop's.
  if (deps.addressLookupCheck ?? config.NODE_ENV !== 'test') {
    app.addHook('onReady', async () => {
      try {
        const published = await app.menuSource.latest(app.locationId);
        await checkAddressLookups({
          config,
          geocoder,
          mapToken: lookup.mapToken,
          delivery: published?.document.delivery,
          log: app.log,
          ...(deps.db === undefined
            ? {}
            : {
                incidents: {
                  store: new SupportIncidentStore(deps.db, idGen),
                  locationId: app.locationId,
                  now: clock.now(),
                },
              }),
        });
      } catch {
        // A check is not worth a hub that will not start; it runs again on the next start.
        app.log.warn('The address lookup check at start-up could not run');
      }
    });
  }

  // Card payments (M6): the gateway resolves saved attempts to their original binding;
  // background recovery advances unresolved attempts on their saved, authorized intent.
  const cards = cardPayments(config, deps.db, clock, idGen, deps.payments?.transport);
  app.decorate('cards', cards);
  const recovery =
    cards === undefined || deps.payments?.recovery?.enabled === false
      ? undefined
      : new CheckoutRecoveryScheduler({
          target: {
            pending: (limit, after) => cards.gateway.pending(app.locationId, limit, after),
            advance: (id) => cards.gateway.advance(app.locationId, id),
          },
          intervalMs: config.PAYMENT_RECOVERY_MS,
          onError: (err, attemptId) => {
            app.log.error({ err, attemptId }, 'checkout recovery');
          },
        });
  app.decorate('checkoutRecovery', recovery);
  if (recovery !== undefined) {
    app.addHook('onClose', async () => {
      await recovery.stop();
    });
  }
  // M6-T09: card refunds still open finish on their saved command and key. Stripe-pending
  // refunds are polled on the slow path; a lost reply or an outage retries soon.
  const refundRecovery =
    cards === undefined || deps.payments?.recovery?.enabled === false
      ? undefined
      : new CheckoutRecoveryScheduler({
          target: {
            pending: (limit, after) => cards.refunds.pending(app.locationId, limit, after),
            advance: (id) => cards.refunds.advance(app.locationId, id),
          },
          intervalMs: config.PAYMENT_RECOVERY_MS,
          quietStates: new Set(['PENDING', 'CONFIGURATION_REQUIRED', 'EXCEPTION']),
          transientStates: new Set(['UNKNOWN', 'WAITING']),
          onError: (err, refundId) => {
            app.log.error({ err, refundId }, 'card refund recovery');
          },
        });
  app.decorate('refundRecovery', refundRecovery);
  if (refundRecovery !== undefined) {
    app.addHook('onClose', async () => {
      await refundRecovery.stop();
    });
  }

  // M8-T07b order texts: queued by the online intake after its answer, sent by one hub
  // process at a time. With no provider (every production hub today) none of this exists:
  // nothing is queued, nothing is sent, and the website is told the shop cannot text.
  const messageProvider =
    deps.db === undefined ? null : messageProviderFor(config, deps.messages?.provider);
  const orderTexts =
    deps.db === undefined || messageProvider === null
      ? undefined
      : orderTextsFor(deps.db, messageProvider);
  function orderTextsFor(
    db: Db,
    provider: MessageProvider,
  ): { texts: IntakeTexts; sender: CustomerMessageSender; lease: HubLease } {
    const queue = new CustomerMessages({ db, clock, ids: idGen, provider });
    /** Who a text says it is from; null when the shop's name cannot go in one. */
    const shop = () => {
      const phone = CustomerMessageShopSchema.shape.phone.safeParse(config.STORE_PHONE ?? null);
      const from = CustomerMessageShopSchema.safeParse({
        name: app.location.name,
        phone: phone.success ? phone.data : null,
      });
      return from.success ? from.data : null;
    };
    const lease = new HubLease(db, 'customer-messages', pumpId, clock);
    let checkedAt = Number.NEGATIVE_INFINITY;
    let holds = false;
    const sender = new CustomerMessageSender({
      store: new CustomerMessageStore(db),
      provider,
      clock,
      workerId: pumpId,
      log: app.log,
      // Unlike screen updates, a lease that cannot be read means wait: a text that goes a
      // little later (or expires) is no loss, two hubs sending is not worth the chance.
      gate: async () => {
        const t = clock.nowMs();
        if (t - checkedAt >= 2_000) {
          checkedAt = t;
          holds = await lease.holds().catch(() => false);
        }
        return holds;
      },
    });
    return {
      lease,
      sender,
      texts: {
        available: async () =>
          shop() !== null && (await readCustomerMessageSettings(db, app.locationId)).enabled,
        enqueue: async (message) => {
          const from = shop();
          if (from === null) return undefined;
          return queue.enqueue({ locationId: app.locationId, shop: from, ...message });
        },
      },
    };
  }
  app.decorate('customerMessageSender', orderTexts?.sender);
  if (orderTexts !== undefined) {
    app.addHook('onReady', async () => {
      // A starting hub takes the lease over, as it does for the pump (R-09).
      await orderTexts.lease.takeOver().catch((error: unknown) => {
        app.log.error(
          { error: error instanceof Error ? error.name : 'unknown' },
          'could not take the order texts lease',
        );
      });
      if (deps.messages?.loop !== false) void orderTexts.sender.start();
    });
    app.addHook('onClose', async () => {
      await orderTexts.sender.stop();
    });
  }

  // M8-T02 (ADR-0015): the hub calls out to the ordering service; nothing calls in.
  const onlineClient =
    deps.online?.client ??
    (config.ONLINE_ORDERING_URL !== undefined && config.ONLINE_ORDERING_KEY !== undefined
      ? httpOrderingClient(config.ONLINE_ORDERING_URL, config.ONLINE_ORDERING_KEY)
      : undefined);
  const orderService = app.orders;
  const onlineIntake =
    onlineClient === undefined || orderService === undefined || deps.db === undefined
      ? undefined
      : onlineIntakeFor(onlineClient, orderService, deps.db);
  function onlineIntakeFor(client: OrderingClient, orders: OrderService, db: Db): OnlineIntake {
    return new OnlineIntake({
      client,
      orders: intakeOrders(orders, new AiOrderRequestStore(db), () => app.locationId, clock),
      latestMenu: () => menuSource.latest(app.locationId),
      clock,
      store: {
        get name() {
          return app.location.name;
        },
        phone: config.STORE_PHONE ?? null,
        get timeZone() {
          return app.location.timeZone;
        },
      },
      delivery: () => onlineDeliveryOn(db, app.locationId),
      maxOpenDrafts: config.ONLINE_ORDERING_MAX_OPEN_DRAFTS,
      ...(orderTexts === undefined ? {} : { texts: orderTexts.texts }),
      // Paused by the shop, or today is closed: the storefront then takes nothing.
      accepting: async () =>
        config.ONLINE_ORDERING === 'on' &&
        !(await onlineOrderingPaused(db, app.locationId)) &&
        !(await businessDayClosed(db, app.locationId, clock.now())),
      // Phone orders through the service (M7-T13) do not follow ONLINE_ORDERING: the website
      // may be closed while the agent takes orders. A manager's pause and a closed day stop both.
      ...(config.AI_ORDERS_VIA_ORDERING_SERVICE === 'on'
        ? {
            phoneOrders: async () =>
              !(await onlineOrderingPaused(db, app.locationId)) &&
              !(await businessDayClosed(db, app.locationId, clock.now())),
          }
        : {}),
      onError: (err, orderId) => {
        // The error's own text only: never a request, a header or a customer.
        app.log.warn({ err, orderId }, 'online order intake');
      },
    });
  }
  app.decorate('onlineIntake', onlineIntake);
  const onlineLoop =
    onlineIntake === undefined || deps.online?.loop === false
      ? undefined
      : new IntakeLoop(
          () => onlineIntake.runOnce(),
          config.ONLINE_ORDERING_POLL_MS,
          (err) => {
            app.log.error({ err }, 'online order intake pass');
          },
        );
  if (onlineLoop !== undefined)
    app.addHook('onClose', async () => {
      await onlineLoop.stop();
    });

  // M7-T13 (ADR-0018): AI phone orders through the same ordering service, only when switched
  // on. Its own loop, lease and errors: nothing it does can hold up web orders, ordering,
  // printing or the kitchen, and nothing they do can hold it up.
  const aiRelayClient =
    config.AI_ORDERS_VIA_ORDERING_SERVICE !== 'on'
      ? undefined
      : (deps.aiRelay?.client ??
        (config.ONLINE_ORDERING_URL !== undefined && config.ONLINE_ORDERING_KEY !== undefined
          ? httpAiRelayClient(config.ONLINE_ORDERING_URL, config.ONLINE_ORDERING_KEY)
          : undefined));
  if (config.AI_ORDERS_VIA_ORDERING_SERVICE === 'on' && aiRelayClient === undefined)
    app.log.warn(
      'AI_ORDERS_VIA_ORDERING_SERVICE is on but ONLINE_ORDERING_URL and ONLINE_ORDERING_KEY are not set: no phone orders are taken from the ordering service',
    );
  const aiRelayIntake =
    aiRelayClient === undefined || orderService === undefined || deps.db === undefined
      ? undefined
      : new AiRelayIntake({
          client: aiRelayClient,
          hub: aiRelayHub(app, orderService, deps.db),
          clock,
          lease: new HubLease(deps.db, AI_RELAY_LEASE, pumpId, clock),
          log: {
            info: (msg) => {
              app.log.info(msg);
            },
            warn: (obj, msg) => {
              app.log.warn(obj, msg);
            },
          },
          ...(deps.aiRelay?.sleep === undefined ? {} : { sleep: deps.aiRelay.sleep }),
          ...(deps.aiRelay?.holdSeconds === undefined
            ? {}
            : { holdSeconds: deps.aiRelay.holdSeconds }),
          ...(deps.aiRelay?.minPullMs === undefined ? {} : { minPullMs: deps.aiRelay.minPullMs }),
          ...(deps.aiRelay?.standbyMs === undefined ? {} : { standbyMs: deps.aiRelay.standbyMs }),
        });
  app.decorate('aiRelayIntake', aiRelayIntake);
  if (aiRelayIntake !== undefined)
    app.addHook('onClose', async () => {
      // Aborts the held request at once.
      await aiRelayIntake.stop();
    });

  // BLUEPRINT §5.2 / ADR-0009: is the internet up? (cards, phone alerts, off-site backups).
  const internetUrl =
    config.INTERNET_CHECK_URL === 'off'
      ? undefined
      : (config.INTERNET_CHECK_URL ??
        (config.NODE_ENV === 'test' ? undefined : 'https://api.stripe.com/'));
  const internet = new InternetMonitor({
    url: internetUrl,
    onChange: (state) => {
      if (state === 'down') app.log.warn('internet is down: card payments are unavailable');
      else app.log.info({ state }, 'internet check');
    },
  });
  app.decorate('internet', internet);
  app.addHook('onReady', (done) => {
    internet.start();
    done();
  });
  app.addHook('onClose', (_instance, done) => {
    internet.stop();
    done();
  });

  // M10-T08 retention sweep (docs/security/PRIVACY.md): a minute after start, then daily.
  // Idempotent, so two hub processes sweeping is harmless. Off in tests (they call it).
  // Then the outbox retention run (backlog 4), off unless OUTBOX_RETENTION_DAYS is set.
  let sweepTimer: NodeJS.Timeout | undefined;
  const sweepDb = deps.db;
  if (sweepDb !== undefined && config.NODE_ENV !== 'test') {
    const sweep = () => {
      privacySweep(sweepDb, {
        now: clock.now(),
        callerRetentionDays: config.PRIVACY_CALLER_RETENTION_DAYS,
      })
        .then((result) => {
          app.log.info({ result }, 'privacy retention sweep');
        })
        .catch((error: unknown) => {
          app.log.error({ err: error }, 'privacy retention sweep failed');
        })
        .then(() =>
          runOutboxRetention(sweepDb, {
            clock,
            retentionDays: config.OUTBOX_RETENTION_DAYS,
            log: app.log,
          }),
        )
        .catch(() => undefined);
    };
    app.addHook('onReady', (done) => {
      sweepTimer = setTimeout(function again() {
        sweep();
        sweepTimer = setTimeout(again, 86_400_000).unref();
      }, 60_000).unref();
      done();
    });
    app.addHook('onClose', (_instance, done) => {
      if (sweepTimer !== undefined) clearTimeout(sweepTimer);
      done();
    });
  }

  // Resolve location and restore pre-T10 schedules before any scheduled job can run.
  app.addHook('onReady', (done) => {
    if (outboxPump !== undefined)
      void (pumpLease?.takeOver() ?? Promise.resolve())
        .catch((error: unknown) => {
          app.log.error({ err: error }, 'could not take the pump lease');
        })
        .then(() => outboxPump.start());
    void recovery?.start();
    void refundRecovery?.start();
    onlineLoop?.start();
    if (deps.aiRelay?.loop !== false) aiRelayIntake?.start();
    done();
  });

  // M10-T06: a successful change has committed its outbox events by the time it answers.
  // Wake the pump now instead of at its next poll (up to 250 ms): terminals and kitchen
  // screens see the change at once. Only wakes an idle pump; a busy one keeps going.
  app.addHook('onResponse', (request, reply, done) => {
    if (request.method !== 'GET' && request.method !== 'HEAD' && reply.statusCode < 400)
      outboxPump?.poke();
    done();
  });

  // R-102: one warning when a screen gives up before the hub answers (request-abort.ts).
  const requestStartedMs = new WeakMap<object, number>();
  app.addHook('onRequest', (request, _reply, done) => {
    requestStartedMs.set(request, performance.now());
    done();
  });
  app.addHook('onRequestAbort', (request, done) => {
    const fields = abortedRequestLog(
      {
        id: request.id,
        method: request.method,
        routePattern: request.routeOptions.url,
        upgrade: request.headers.upgrade,
      },
      requestStartedMs.get(request),
      performance.now(),
    );
    if (fields !== undefined) app.log.warn(fields, ABORTED_REQUEST_MESSAGE);
    done();
  });

  app.addHook('onSend', (request, reply, payload, done) => {
    reply.header(REQUEST_ID_HEADER, request.id);
    // M10-T02: shared terminals' browsers must not keep private answers, guess content
    // types or show the hub inside another page. A route with its own caching keeps it.
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    // M10-T03: once the hub speaks HTTPS, browsers keep to it.
    if (config.HTTPS_PFX_FILE !== undefined)
      reply.header('strict-transport-security', 'max-age=31536000');
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    done(null, payload);
  });

  app.setNotFoundHandler((request, reply) => {
    const body: ApiErrorBody = {
      error: {
        code: 'NOT_FOUND',
        message: `Route ${request.method} ${request.url} not found`,
        retryable: false,
        requestId: request.id,
      },
    };
    void reply.status(404).send(body);
  });

  app.setErrorHandler((error: unknown, request, reply) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'PBD01')
      error = ApiError.conflict(
        'BUSINESS_DAY_CLOSED',
        'This business day is closed. New orders, payments and No sale must wait until the next business day.',
      );
    if (error instanceof ApiError) {
      const body: ApiErrorBody = {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
          ...(error.path !== undefined ? { path: error.path } : {}),
          retryable: error.retryable,
          requestId: request.id,
        },
      };
      if (error.statusCode >= 500) request.log.error({ err: error }, error.code);
      void reply.status(error.statusCode).send(body);
      return;
    }

    // Fastify's own errors (bad JSON, payload too large, etc.) carry a statusCode < 500.
    const fastifyStatus = (error as { statusCode?: unknown }).statusCode;
    if (typeof fastifyStatus === 'number' && fastifyStatus >= 400 && fastifyStatus < 500) {
      const fastifyCode = (error as { code?: unknown }).code;
      const body: ApiErrorBody = {
        error: {
          code: typeof fastifyCode === 'string' ? fastifyCode : 'BAD_REQUEST',
          message: error instanceof Error ? error.message : 'Bad request',
          retryable: false,
          requestId: request.id,
        },
      };
      void reply.status(fastifyStatus).send(body);
      return;
    }

    // A known kind of failure (invalid data, a database outage, a clash): answer honestly, so
    // a terminal's queue retries only what can succeed later.
    const known = classifyError(error);
    if (known !== undefined) {
      if (known.statusCode >= 500) request.log.warn({ err: error }, known.code);
      else request.log.error({ err: error }, `unhandled ${known.code}`);
      const body: ApiErrorBody = {
        error: {
          code: known.code,
          message: known.message,
          ...(known.details !== undefined ? { details: known.details } : {}),
          retryable: known.retryable,
          requestId: request.id,
        },
      };
      void reply.status(known.statusCode).send(body);
      return;
    }

    // Anything else is a bug: retrying the same request fails the same way. Log it fully,
    // tell the client nothing specific.
    request.log.error({ err: error }, 'unhandled error');
    const body: ApiErrorBody = {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Something went wrong on the server.',
        retryable: false,
        requestId: request.id,
      },
    };
    void reply.status(500).send(body);
  });

  installAuth(app, { service: () => app.auth });
  installIdempotency(app, { store: idempotencyStore, clock });
  if (config.APPS_ROOT !== undefined)
    void app.register(appRoutes, {
      root: config.APPS_ROOT,
      sourceMaps: deps.apps?.sourceMaps ?? config.NODE_ENV !== 'production',
      map: lookup.mapToken !== undefined,
    });
  void app.register(healthRoutes, { prefix: '/v1' });
  void app.register(menuRoutes, { prefix: '/v1' });
  void app.register(integrationRoutes, { prefix: '/v1' });
  void app.register(aiOrderRoutes, { prefix: '/v1' });
  void app.register(quoteRoutes, { prefix: '/v1' });
  void app.register(adminMenuRoutes, { prefix: '/v1' });
  void app.register(adminRecipesRoutes, { prefix: '/v1' });
  void app.register(ordersRoutes, { prefix: '/v1' });
  void app.register(printingRoutes, { prefix: '/v1' });
  void app.register(customerRoutes, { prefix: '/v1' });
  void app.register(driverShiftRoutes, { prefix: '/v1' });
  void app.register(dispatchRoutes, { prefix: '/v1' });
  void app.register(dispatchPlanRoutes, {
    prefix: '/v1',
    intervalMs: deps.dispatchPlanner?.intervalMs ?? (config.NODE_ENV === 'test' ? 0 : 15_000),
  });
  void app.register(cashRoutes, { prefix: '/v1' });
  void app.register(tenderRoutes, { prefix: '/v1' });
  void app.register(registerRoutes, { prefix: '/v1' });
  void app.register(paymentReminderRoutes, { prefix: '/v1' });
  void app.register(onlineOrderingRoutes, { prefix: '/v1' });
  void app.register(cardRoutes, { prefix: '/v1' });
  void app.register(cardRefundRoutes, { prefix: '/v1' });
  void app.register(callerIdRoutes, { prefix: '/v1', simulator: config.NODE_ENV !== 'production' });
  void app.register(geocodingRoutes, { prefix: '/v1', provider: geocoder });
  void app.register(deliveryRoutes, { prefix: '/v1', provider: geocoder });
  void app.register(addressSuggestRoutes, { prefix: '/v1', provider: addressSuggester });
  void app.register(mapConfigRoutes, { prefix: '/v1', mapToken: lookup.mapToken });
  void app.register(orderHistoryRoutes, { prefix: '/v1' });
  void app.register(reportRoutes, { prefix: '/v1' });
  void app.register(businessDayRoutes, { prefix: '/v1' });
  void app.register(timeClockRoutes, { prefix: '/v1' });
  void app.register(kitchenRoutes, { prefix: '/v1' });
  void app.register(authRoutes, { prefix: '/v1' });
  void app.register(devicesRoutes, { prefix: '/v1' });
  void app.register(staffRoutes, { prefix: '/v1' });
  void app.register(routeSuggestionRoutes, { prefix: '/v1' });
  void app.register(shiftPlanRoutes, { prefix: '/v1' });
  void app.register(settlementRoutes, { prefix: '/v1' });
  void app.register(aiTranscriptRoutes, { prefix: '/v1' });
  void app.register(loyaltyRoutes, { prefix: '/v1' });
  void app.register(customerCreditRoutes, { prefix: '/v1' });
  void app.register(staffingSuggestionRoutes, { prefix: '/v1' });
  void app.register(storeSettingsRoutes, { prefix: '/v1', messageProvider });
  void app.register(tipsReportRoutes, { prefix: '/v1' });
  void app.register(reportTrendRoutes, { prefix: '/v1' });
  void app.register(reportOperationsRoutes, { prefix: '/v1' });
  void app.register(reportServiceRoutes, { prefix: '/v1' });
  void app.register(reportCustomersRoutes, { prefix: '/v1' });
  void app.register(reportSummaryRoutes, { prefix: '/v1' });
  void app.register(reportDeliveryRoutes, { prefix: '/v1' });
  void app.register(reportExceptionsRoutes, { prefix: '/v1' });
  void app.register(reportLaborRoutes, { prefix: '/v1' });
  void app.register(reportUsageRoutes, { prefix: '/v1' });
  void app.register(reportOverviewRoutes, { prefix: '/v1' });
  void app.register(reportDrillRoutes, { prefix: '/v1' });
  void app.register(reportHourlyRoutes, { prefix: '/v1' });
  void app.register(itemAvailabilityRoutes, { prefix: '/v1' });
  void app.register(auditRoutes, { prefix: '/v1' });
  void app.register(supportRoutes, { prefix: '/v1' });
  const authService = app.auth;
  void app.register(realtimePlugin, {
    prefix: '/v1',
    hub: realtime,
    idGen,
    ...(authService === undefined
      ? {}
      : { authenticate: ticketAuthenticator((t) => authService.redeemWsTicket(t)) }),
    ...(deps.realtime?.heartbeatMs === undefined ? {} : { heartbeatMs: deps.realtime.heartbeatMs }),
  });

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
    clock: Clock;
    startedAt: Date;
    realtime: RealtimeHub;
    db: Db | undefined;
    /** Read-only report stores use this handle (their own pool on a hub; else `db`). */
    reportDb: Db | undefined;
    outbox: OutboxQueue | undefined;
    outboxPump: OutboxPump | undefined;
    menuSource: MenuSource;
    menuStore: MenuStore | undefined;
    orders: OrderService | undefined;
    /** M8-T02: the hub's side of online ordering; undefined when not configured. */
    onlineIntake: OnlineIntake | undefined;
    /** M7-T13: AI phone orders through the ordering service; undefined when not switched on. */
    aiRelayIntake: AiRelayIntake | undefined;
    /** M8-T07b: the order-text sender, or undefined when this hub has no provider. */
    customerMessageSender: CustomerMessageSender | undefined;
    auth: AuthService | undefined;
    idGen: IdGen;
    /** Location row id (slug until resolved on startup when there is no database). */
    locationId: string;
    /** Time zone and business-day cutoff (Q-14) of the location. */
    location: { name: string; timeZone: string; businessDayCutoff: string };
    /** Card payments, or undefined when CARD_PAYMENTS is off or there is no database. */
    cards: CardPayments | undefined;
    checkoutRecovery: CheckoutRecoveryScheduler | undefined;
    /** M6-T09: background completion of card refunds (same scheduler, its own set). */
    refundRecovery: CheckoutRecoveryScheduler | undefined;
    /** Whether the shop's internet answers (BLUEPRINT §5.2). */
    internet: InternetMonitor;
  }
}

/**
 * M10-T03 (threat T-06): HTTPS when the hub has its certificate. The passphrase is read from
 * its own file, never from the environment or a log. A missing or unreadable file stops the
 * hub at start (better than silently serving PINs over plain HTTP).
 */
function httpsOptions(config: AppConfig): { https?: { pfx: Buffer; passphrase: string } } {
  if (config.HTTPS_PFX_FILE === undefined || config.HTTPS_PFX_PASSPHRASE_FILE === undefined)
    return {};
  return {
    https: {
      pfx: readFileSync(config.HTTPS_PFX_FILE),
      // A file editor's byte-order mark and final line end are not part of the passphrase;
      // spaces inside it are.
      passphrase: readFileSync(config.HTTPS_PFX_PASSPHRASE_FILE, 'utf8')
        .replace(BYTE_ORDER_MARK, '')
        .replace(/\r?\n$/, ''),
    },
  };
}

/** A byte-order mark at the start of a text file (written by some editors). */
const BYTE_ORDER_MARK = new RegExp(`^${String.fromCharCode(0xfeff)}`);
