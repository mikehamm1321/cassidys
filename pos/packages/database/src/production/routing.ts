import {
  MenuDocumentSchema,
  OrderSnapshotSchema,
  kitchenAmounts,
  type MenuDocument,
  type OrderSnapshot,
  type RecipeTable,
} from '@cassidys/contracts';
import type { IdGen } from '@cassidys/domain';
import {
  kitchenSpecials,
  kitchenTicket,
  sameDriverReceipt,
  type KitchenOrder,
  type TicketDocument,
} from '@cassidys/printing';
import type { Transaction } from 'kysely';
import type { Database } from '../schema';
import type { OrderWrite } from '../orders/store';
import { PrintJobStore } from './print-jobs';
import { OutboxQueue } from '../outbox/queue';
import { itemKitchenAmounts, loadRecipeTable } from './recipe-portions';
import { hasKitchenFood, isDriversStation, stationRouting } from './shop-stations';
import {
  driverSlip,
  driversStationIds,
  isolatedSlip,
  requestDriverSlipRefresh,
  slipBanner,
  stationPrinter,
} from './driver-slip';

export class ProductionRoutingError extends Error {
  override readonly name = 'ProductionRoutingError';
}
const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
      .join(',')}}`;
  return JSON.stringify(value);
};
/** The loaded recipe ounces and the menu the order was priced on (Q-67); absent when none. */
interface RecipeContext {
  table: RecipeTable;
  menu: MenuDocument;
}

async function recipeContext(
  trx: Transaction<Database>,
  snapshot: OrderSnapshot,
): Promise<RecipeContext | undefined> {
  const table = await loadRecipeTable(trx, snapshot.locationId);
  if (table.size === 0) return undefined;
  const row = await trx
    .selectFrom('menu_versions')
    .select('document')
    .where('id', '=', snapshot.menuVersionId)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const parsed = MenuDocumentSchema.safeParse(row.document);
  return parsed.success ? { table, menu: parsed.data } : undefined;
}

type KitchenLine = KitchenOrder['lines'][number];
/** JSON as stored in the ticket's event (no undefined keys), in a fixed key order. */
const stored = (value: unknown): string => stable(JSON.parse(JSON.stringify(value)));
/** A line as the cook reads it: recipe ounces follow today's recipe table, not the order. */
const lineSeen = ({ lineId, quantity, kitchen }: KitchenLine): KitchenLine => ({
  lineId,
  quantity,
  kitchen,
});
const sameLineSeen = (a: KitchenLine, b: KitchenLine): boolean =>
  stored(lineSeen(a)) === stored(lineSeen(b));
/**
 * What a station's cooks read off its ticket, to decide whether it changed. Not the delivery
 * zone (on no ticket), not recipe ounces (a recipe edit is not an order change, A3-02) and
 * not free items (owner 2026-11-24: on no kitchen ticket or screen; a ticket stored before
 * that may still list some, and compares equal all the same).
 */
function seenByCooks(order: KitchenOrder): string {
  const { type, tableNumber, scheduledAt, note } = order.fulfillment;
  return stored({
    displayNumber: order.displayNumber,
    fulfillment: { type, tableNumber, scheduledAt, note },
    lines: order.lines.map(lineSeen),
    specials: order.specials,
  });
}
/** A line the cooks see unchanged keeps the ounces its earlier ticket already printed. */
function keepPrintedAmounts(order: KitchenOrder, previous: KitchenOrder): KitchenOrder {
  return {
    ...order,
    lines: order.lines.map((line) => {
      const old = previous.lines.find((l) => l.lineId === line.lineId);
      if (!old || !sameLineSeen(old, line)) return line;
      return { ...lineSeen(line), ...(old.amounts === undefined ? {} : { amounts: old.amounts }) };
    }),
  };
}

function kitchenOrder(
  snapshot: OrderSnapshot,
  lineIds: ReadonlySet<string>,
  recipes?: RecipeContext,
): KitchenOrder {
  if (!snapshot.quote.ok)
    throw new ProductionRoutingError('Kitchen routing requires a priced order');
  return {
    displayNumber: snapshot.displayNumber,
    fulfillment: snapshot.fulfillment,
    lines: snapshot.quote.lines
      .filter((l) => lineIds.has(l.lineId))
      .map(({ lineId, quantity, kitchen, sizeKey }) => {
        const cartLine = snapshot.cart.lines.find(
          (c, i) => (c.lineId ?? `line-${String(i + 1)}`) === lineId,
        );
        const input =
          recipes === undefined || cartLine === undefined
            ? undefined
            : {
                menu: recipes.menu,
                table: recipes.table,
                line: cartLine,
                sizeKey,
                kitchenModifiers: kitchen.modifiers,
              };
        // A pizza (contracts), else a sandwich, twists, bread sticks (V-4); never a salad.
        const amounts =
          input === undefined ? undefined : (kitchenAmounts(input) ?? itemKitchenAmounts(input));
        return { lineId, quantity, kitchen, ...(amounts === undefined ? {} : { amounts }) };
      }),
    // Owner 2026-11-24: no station is told of a free item (they are named on the driver's
    // receipt, which reads the order's quote, never this copy). The key stays: a kitchen
    // order is stored and served in this shape (contracts `KitchenOrderSchema`).
    complimentary: [],
    // Wave 21: a lunch special's name above its lines, on each station that gets one of them.
    // Only this ticket's lines, and only when there is one: a ticket printed before is
    // compared with this one (`stable`), and an order without a special must compare equal.
    ...stationSpecials(snapshot, lineIds),
  };
}

function stationSpecials(
  snapshot: OrderSnapshot,
  lineIds: ReadonlySet<string>,
): Pick<KitchenOrder, 'specials'> {
  if (!snapshot.quote.ok) return {};
  const specials = kitchenSpecials(snapshot.quote.adjustments)
    .map((special) => ({ ...special, lineIds: special.lineIds.filter((id) => lineIds.has(id)) }))
    .filter((special) => special.lineIds.length > 0);
  return specials.length === 0 ? {} : { specials };
}

/** Called inside the locked order-revision transaction. No hardware I/O or pricing. */
/** The wall ticket is taken down because the order moved or started, not cancelled. */
export const ADVANCE_MOVED_REASON = 'Advance order moved or started';

/** The key in `locations.settings` that turns cancel tickets on (D-4a). */
export const CANCEL_TICKETS_SETTINGS_KEY = 'cancelTickets';

/** On only when the shop's setting is exactly `true`; missing, false or anything else is off. */
export function cancelTicketsOn(
  settings: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  return settings?.[CANCEL_TICKETS_SETTINGS_KEY] === true;
}

const MONEY_EVENTS: ReadonlySet<string> = new Set([
  'OrderCashCaptured',
  'OrderCardCaptured',
  'OrderExternalCardRecorded',
  'OrderCustomerCreditRecorded',
  'OrderPaymentReversed',
  'OrderTenderCorrected',
  'OrderTenderRefunded',
  'OrderCardRefunded',
]);

/**
 * True when a write only moves money (a payment recorded or captured, a card refund): it
 * changes neither food nor fulfillment, so it is never routed to the kitchen or printed.
 */
export function movesOnlyMoney(events: readonly { type: string }[]): boolean {
  return events.length > 0 && events.every((e) => MONEY_EVENTS.has(e.type));
}

export async function routeProduction(
  trx: Transaction<Database>,
  write: OrderWrite,
  now: Date,
  idGen: IdGen,
  purpose: 'PRODUCTION' | 'SCHEDULED_PAPER' | 'ADVANCE_NOTICE' = 'PRODUCTION',
  /** A live hub refuses to send food when no station is turned on (risk R-01). */
  requireStation = false,
): Promise<void> {
  const s = write.snapshot;
  // Money moving (a capture, or a card refund Stripe already made, M6-T09) changes neither
  // food nor fulfillment. Route configuration may have changed since firing; it must not
  // block the booking or make another ticket.
  if (movesOnlyMoney(write.events)) {
    // ...but the driver's slip says what to collect: a new one once this write commits.
    await requestDriverSlipRefresh(trx, s, now, idGen);
    return;
  }
  // A manager has explicitly confirmed this retry's food is ready. Route changes
  // since its first departure must neither reject that decision nor make new food.
  if (write.events.length === 1 && write.events[0]?.type === 'OrderDeliveryRetryAuthorized') return;
  // Morning paper and the advance wall ticket are paper only: never kitchen-screen work.
  const paper = purpose !== 'PRODUCTION';
  const advance = purpose === 'ADVANCE_NOTICE';
  const firing = write.events.some((e) => e.type === 'OrderFired');
  const cancelling = write.events.some(
    (e) => e.type === 'OrderCancelled' || e.type === 'OrderDeliveryCancelled',
  );
  if (!s.quote.ok) {
    if (
      s.submittedAt === null &&
      ['DRAFT', 'CANCELLED'].includes(s.fulfillmentStatus) &&
      !firing &&
      !paper
    )
      return;
    throw new ProductionRoutingError('Kitchen routing requires a priced order');
  }
  if (!paper && !firing && !cancelling && !['IN_PRODUCTION', 'READY'].includes(s.fulfillmentStatus))
    return;
  const recipes = await recipeContext(trx, s);
  const previousTickets = await trx
    .selectFrom('production_tickets')
    .selectAll()
    .where('order_id', '=', s.id)
    .where('location_id', '=', s.locationId)
    .where('purpose', '=', purpose)
    .orderBy('order_revision', 'desc')
    .execute();
  // Nothing was ever sent to a station: nothing to cancel there.
  if (cancelling && previousTickets.length === 0) return;
  // A change to an order with no ticket so far. Before Q-78 that meant "never sent to the
  // kitchen" and nothing was routed. Since Q-78 an order can be sent with nothing to make
  // (drinks and salads only: no ticket); food added to it afterwards is the kitchen's first
  // sight of the order and must reach it. So: routed when the order was sent, by its own
  // history, and left alone when it never was.
  if (!paper && !firing && previousTickets.length === 0) {
    const sent = await trx
      .selectFrom('order_events')
      .select('seq')
      .where('order_id', '=', s.id)
      .where('location_id', '=', s.locationId)
      .where('type', '=', 'OrderFired')
      .limit(1)
      .executeTakeFirst();
    if (sent === undefined) return;
  }
  // Q-79: only the wall copy of an order taken ahead goes out before it has a number.
  if (s.displayNumber === null && !advance)
    throw new ProductionRoutingError('Kitchen routing needs an order number');
  // Morning paper already out and the food the same: no kitchen paper. The driver's slip is
  // still compared on its own (an address change, a switch to pickup).
  let foodUnchanged = false;
  // Never against a driver's slip: a slip can be newer than the kitchen paper (a payment, a
  // new address, or this very revision's slip printed just before) and would hide a food
  // change from the kitchen.
  const slipStations = new Set(await driversStationIds(trx, s.locationId));
  const lastKitchen = previousTickets.find((t) => !slipStations.has(t.station_id));
  if (paper && !cancelling && lastKitchen) {
    const row = await trx
      .selectFrom('order_revisions')
      .select('snapshot')
      .where('order_id', '=', s.id)
      .where('revision', '=', lastKitchen.order_revision)
      .executeTakeFirstOrThrow();
    const printed = OrderSnapshotSchema.parse(row.snapshot);
    if (printed.quote.ok) {
      // Compare durable food content before consulting current routes. Later status,
      // contact or price-only revisions (including retries) do not need new paper.
      const before = kitchenOrder(
        printed,
        new Set(printed.quote.lines.map((l) => l.lineId)),
        recipes,
      );
      const after = kitchenOrder(s, new Set(s.quote.lines.map((l) => l.lineId)), recipes);
      foodUnchanged = seenByCooks(before) === seenByCooks(after);
    }
  }
  // The wall copy has no driver's slip.
  if (foodUnchanged && advance) return;
  const paperHistory = paper
    ? previousTickets
    : await trx
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', s.id)
        .where('purpose', '=', 'SCHEDULED_PAPER')
        .limit(1)
        .execute();
  const stations = await trx
    .selectFrom('kitchen_stations')
    .selectAll()
    .where('location_id', '=', s.locationId)
    .orderBy('sort')
    .orderBy('id')
    .execute();
  const enabled = stations.filter((station) => station.enabled);
  // The drivers station takes the driver's receipt, never kitchen work (shop-stations.ts).
  const kitchen = enabled.filter((station) => !isDriversStation(station));
  const rules = await trx
    .selectFrom('routing_rules')
    .selectAll()
    .where('location_id', '=', s.locationId)
    .where('enabled', '=', true)
    .orderBy('priority', 'desc')
    .execute();
  const menuRow = await trx
    .selectFrom('menu_versions')
    .select('document')
    .where('id', '=', s.menuVersionId)
    .where('location_id', '=', s.locationId)
    .executeTakeFirst();
  const menu = menuRow === undefined ? undefined : MenuDocumentSchema.parse(menuRow.document);
  const stationRoutes = { menu: menu ?? { items: [], categories: [] }, kitchen, rules };
  const { stationsFor } = stationRouting(stationRoutes);
  // Q-78: an order of salads, sides and drinks only has nothing for the kitchen to make.
  // (No menu found: treated as food, as before.)
  const kitchenFood = menu === undefined || hasKitchenFood(s.quote, stationRoutes);
  if (kitchen.length === 0 && previousTickets.length === 0) {
    // With no station turned on, development sends orders without tickets. A live hub
    // refuses instead: food sent nowhere is an order the kitchen never sees (R-01).
    // (Scheduled morning paper is called without requireStation: a background job must not
    // throw forever; the timed kitchen fire is what is guarded.)
    if (requireStation && firing && kitchenFood)
      throw new ProductionRoutingError(
        'No kitchen station is turned on: turn one on in the admin Printing settings, then send again',
      );
    // No food station on: a delivery's driver's slip still prints when its station is on.
    // (A delivery with no slip at all is shown on the printer status: health.ts.)
    const driverSlipDue =
      !advance && s.fulfillment.type === 'DELIVERY' && enabled.some(isDriversStation);
    if (!driverSlipDue) return;
  }
  if (menu === undefined)
    throw new ProductionRoutingError('Kitchen routing has no menu for this order');
  const destinations = new Map<string, Set<string>>();
  const routeTo = (stationId: string, lineId?: string) => {
    const ids = destinations.get(stationId) ?? new Set<string>();
    if (lineId !== undefined) ids.add(lineId);
    destinations.set(stationId, ids);
  };
  const kitchenIds = new Set(kitchen.map((st) => st.id));
  const kitchenRules = rules.filter((rule) => kitchenIds.has(rule.station_id));
  if (!cancelling && !foodUnchanged) {
    if (kitchenFood && kitchen.length > 0 && kitchenRules.length === 0)
      // Routing never set up (no route on any station turned on): a configuration fault, not
      // one unrouted line. Refused like a hub with no station (R-01) so it is seen and fixed.
      throw new ProductionRoutingError(
        'Kitchen routing is not set up: No kitchen station has a route. Load the printer file (hub:setup printers), then send again',
      );
    // Only lines are routed. A free item goes to no station and makes no ticket of its own
    // (owner 2026-11-24); a delivery's are on the driver's receipt, from the quote.
    for (const line of s.quote.lines)
      for (const stationId of stationsFor(line.itemId)) routeTo(stationId, line.lineId);
  }
  // Every delivery order: the whole order, drinks too, on the driver's receipt.
  if (!cancelling && !advance && s.fulfillment.type === 'DELIVERY')
    for (const station of enabled.filter(isDriversStation))
      for (const line of s.quote.lines) routeTo(station.id, line.lineId);
  const printers = await trx
    .selectFrom('printers')
    .selectAll()
    .where('location_id', '=', s.locationId)
    .execute();
  const location = await trx
    .selectFrom('locations')
    .select(['timezone', 'settings'])
    .where('id', '=', s.locationId)
    .executeTakeFirstOrThrow();
  // Wave 20, owner note 4 (D-4a): a cancel prints nothing unless the shop turns it on. The
  // tickets are still marked cancelled and the kitchen screen is still told. A wall copy
  // taken down because its order moved or started is not a cancel: it still prints.
  const wallMoved =
    advance &&
    cancelling &&
    write.events.some((e) => e.type === 'OrderCancelled' && e.reason === ADVANCE_MOVED_REASON);
  const quietCancel = cancelling && !wallMoved && !cancelTicketsOn(location.settings);
  const printerFor = (station: (typeof stations)[number]) => {
    const printer = stationPrinter(station, printers);
    if (!printer)
      throw new ProductionRoutingError(`Kitchen routing has no printer for station ${station.id}`);
    return printer;
  };
  /** One station's ticket and paper for this revision. */
  const route = async (station: (typeof stations)[number]): Promise<void> => {
    if (paper && station.mode === 'KDS') return;
    const drivers = isDriversStation(station);
    if (foodUnchanged && !drivers) return;
    const printsPaper =
      station.mode !== 'KDS' &&
      (paper || (!s.fulfillment.scheduledAt && paperHistory.length === 0));
    // The driver's receipt is paper only: no wall copy, no screen, nothing when no paper prints
    // now (a scheduled order prints with its morning paper), nothing new once switched off.
    if (drivers && (advance || !printsPaper || (!station.enabled && !cancelling))) return;
    const previousTicket = previousTickets.find((t) => t.station_id === station.id);
    if (previousTicket?.order_revision === s.revision) return;
    const lineIds = destinations.get(station.id);
    if (!previousTicket && !lineIds) return;
    const previousEvent = previousTicket
      ? await trx
          .selectFrom('production_events')
          .select('payload')
          .where('ticket_id', '=', previousTicket.id)
          .where('seq', '=', 1)
          .executeTakeFirstOrThrow()
      : undefined;
    const previous = previousEvent
      ? (previousEvent.payload as { order: KitchenOrder }).order
      : undefined;
    const fresh = () =>
      drivers
        ? kitchenOrder(s, lineIds ?? new Set())
        : kitchenOrder(s, lineIds ?? new Set(), recipes);
    const order =
      cancelling && previous
        ? previous
        : previous && !drivers
          ? keepPrintedAmounts(fresh(), previous)
          : fresh();
    let driverDocument: TicketDocument | undefined;
    if (drivers) {
      const banner = cancelling
        ? 'CANCELLED'
        : !lineIds
          ? 'NOT_DELIVERY'
          : slipBanner(s, previousTicket !== undefined);
      driverDocument = await driverSlip(trx, s, {
        columns: printerFor(station).columns,
        timeZone: location.timezone,
        now,
        ids: idGen,
        banner,
      });
      // A new copy only when what the driver reads changed: the address, the food, the
      // total or what to collect (a status-only revision prints nothing).
      if (previousTicket) {
        const printed = await trx
          .selectFrom('print_jobs')
          .select('document')
          .where('location_id', '=', s.locationId)
          .where('ticket_id', '=', previousTicket.id)
          .where('reprint_of', 'is', null)
          .orderBy('created_at')
          .executeTakeFirst();
        if (printed && sameDriverReceipt(printed.document as TicketDocument, driverDocument))
          return;
      }
    } else if (!cancelling && previous && seenByCooks(order) === seenByCooks(previous)) return;
    const kind = cancelling ? 'CANCELLED' : previous ? 'MODIFIED' : 'ORIGINAL';
    const id = idGen.next(),
      key = `${s.id}/${station.id}/${advance ? 'advance/' : paper ? 'paper/' : ''}${s.revision}`;
    await trx
      .insertInto('production_tickets')
      .values({
        id,
        purpose,
        location_id: s.locationId,
        order_id: s.id,
        order_revision: s.revision,
        station_id: station.id,
        kind,
        // A driver's slip is paper only: nothing to make or bump, never counted as kitchen
        // work (activeKitchenOrderCount, the promise-time load).
        status: cancelling ? 'CANCELLED' : drivers ? 'DONE' : 'QUEUED',
        promised_at: s.promise ? new Date(s.promise.promisedAt) : null,
        fired_at: now,
        completed_at: cancelling || drivers ? now : null,
        updated_at: now,
      })
      .execute();
    const changes: { line: KitchenOrder['lines'][number]; action: 'ADD' | 'CHANGE' | 'REMOVE' }[] =
      [];
    if (cancelling) {
      for (const line of order.lines) changes.push({ line, action: 'REMOVE' });
    } else {
      for (const old of previous?.lines ?? [])
        if (!order.lines.some((l) => l.lineId === old.lineId))
          changes.push({ line: old, action: 'REMOVE' });
      for (const line of order.lines) {
        const old = previous?.lines.find((l) => l.lineId === line.lineId);
        if (!old || !sameLineSeen(old, line))
          changes.push({ line, action: old ? 'CHANGE' : 'ADD' });
      }
    }
    if (changes.length)
      await trx
        .insertInto('production_items')
        .values(
          changes.map(({ line, action }, position) => ({
            ticket_id: id,
            line_id: line.lineId,
            position,
            quantity: line.quantity,
            action,
            kitchen: JSON.stringify(line.kitchen),
          })),
        )
        .execute();
    await trx
      .insertInto('production_events')
      .values({
        id: idGen.next(),
        location_id: s.locationId,
        ticket_id: id,
        seq: 1,
        type: cancelling ? 'CANCELLED' : 'FIRED',
        payload: JSON.stringify({ order, previousTicketId: previousTicket?.id ?? null }),
        idempotency_key: key,
        device_id: write.actor.deviceId,
        employee_id: write.actor.employeeId,
        occurred_at: now,
      })
      .execute();
    if (printsPaper && !quietCancel) {
      const printer = printerFor(station);
      const document =
        driverDocument ??
        kitchenTicket(order, {
          columns: printer.columns,
          station: station.name,
          sentAt: now.toISOString(),
          timeZone: location.timezone,
          ...(s.promise ? { promisedAt: s.promise.promisedAt } : {}),
          ...(previous && !cancelling ? { previous } : {}),
          cancelled: cancelling,
          ...(advance ? { advance: true } : {}),
          ...(wallMoved ? { wallMoved: true } : {}),
        });
      await new PrintJobStore(trx).enqueue(
        {
          id: idGen.next(),
          locationId: s.locationId,
          printerId: printer.id,
          ticketId: id,
          key,
          document,
          now,
          deviceId: write.actor.deviceId,
          ...(write.actor.employeeId ? { employeeId: write.actor.employeeId } : {}),
        },
        trx,
      );
    }
    // No kitchen screen shows the driver's receipt.
    if (!paper && !drivers)
      await OutboxQueue.enqueue(trx, {
        id: idGen.next(),
        locationId: s.locationId,
        topic: `kitchen.${station.id}`,
        eventType: 'production.changed',
        payload: { ticketId: id, stationId: station.id, orderId: s.id, revision: s.revision, kind },
        availableAt: now,
      });
  };
  for (const station of stations) {
    // A driver's slip problem never stops kitchen paper: its own savepoint; a failure is a
    // failed print job the printer status shows (isolatedSlip).
    if (isDriversStation(station))
      await isolatedSlip(trx, {
        locationId: s.locationId,
        orderId: s.id,
        displayNumber: s.displayNumber,
        revision: s.revision,
        printerId: stationPrinter(station, printers)?.id,
        stationId: station.id,
        now,
        ids: idGen,
        step: () => route(station),
      });
    else await route(station);
  }
  if (cancelling)
    await trx
      .updateTable('production_tickets')
      .set({
        status: 'CANCELLED',
        completed_at: now,
        updated_at: now,
        version: (eb) => eb('version', '+', 1),
      })
      .where('order_id', '=', s.id)
      .where('purpose', '=', purpose)
      .where('status', '!=', 'CANCELLED')
      .execute();
}
