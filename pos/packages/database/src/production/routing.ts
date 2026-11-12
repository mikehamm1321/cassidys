import {
  MenuDocumentSchema,
  OrderSnapshotSchema,
  kitchenAmounts,
  type OrderSnapshot,
  type RecipeMenu,
  type RecipeTable,
} from '@cassidys/contracts';
import type { IdGen } from '@cassidys/domain';
import { kitchenTicket, type KitchenOrder } from '@cassidys/printing';
import type { Transaction } from 'kysely';
import type { Database } from '../schema';
import type { OrderWrite } from '../orders/store';
import { PrintJobStore } from './print-jobs';
import { OutboxQueue } from '../outbox/queue';
import { loadRecipeTable } from './recipe-portions';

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
  menu: RecipeMenu;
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

function kitchenOrder(
  snapshot: OrderSnapshot,
  lineIds: ReadonlySet<string>,
  recipes?: RecipeContext,
): KitchenOrder {
  if (!snapshot.quote.ok)
    throw new ProductionRoutingError('Kitchen routing requires a priced order');
  if (snapshot.displayNumber === null)
    throw new ProductionRoutingError('Kitchen routing needs an order number');
  return {
    displayNumber: snapshot.displayNumber,
    fulfillment: snapshot.fulfillment,
    lines: snapshot.quote.lines
      .filter((l) => lineIds.has(l.lineId))
      .map(({ lineId, quantity, kitchen, sizeKey }) => {
        const cartLine = snapshot.cart.lines.find(
          (c, i) => (c.lineId ?? `line-${String(i + 1)}`) === lineId,
        );
        const amounts =
          recipes === undefined || cartLine === undefined
            ? undefined
            : kitchenAmounts({
                menu: recipes.menu,
                table: recipes.table,
                line: cartLine,
                sizeKey,
                kitchenModifiers: kitchen.modifiers,
              });
        return { lineId, quantity, kitchen, ...(amounts === undefined ? {} : { amounts }) };
      }),
    complimentary: snapshot.quote.complimentary.map(({ ruleId, label, quantity, declined }) => ({
      ruleId,
      label,
      quantity,
      declined,
    })),
  };
}

/** Called inside the locked order-revision transaction. No hardware I/O or pricing. */
/** The wall ticket is taken down because the order moved or started, not cancelled. */
export const ADVANCE_MOVED_REASON = 'Advance order moved or started';

const MONEY_EVENTS: ReadonlySet<string> = new Set([
  'OrderCashCaptured',
  'OrderCardCaptured',
  'OrderExternalCardRecorded',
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
  if (movesOnlyMoney(write.events)) return;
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
  if (((!paper && !firing) || cancelling) && previousTickets.length === 0) return;
  if (paper && !cancelling && previousTickets[0]) {
    const row = await trx
      .selectFrom('order_revisions')
      .select('snapshot')
      .where('order_id', '=', s.id)
      .where('revision', '=', previousTickets[0].order_revision)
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
      if (stable(before) === stable(after)) return;
    }
  }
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
  if (enabled.length === 0 && previousTickets.length === 0) {
    // With no station turned on, development sends orders without tickets. A live hub
    // refuses instead: food sent nowhere is an order the kitchen never sees (R-01).
    // (Scheduled morning paper is called without requireStation: a background job must not
    // throw forever; the timed kitchen fire is what is guarded.)
    if (requireStation && firing)
      throw new ProductionRoutingError(
        'No kitchen station is turned on: turn one on in the admin Printing settings, then send again',
      );
    return;
  }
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
    .executeTakeFirstOrThrow();
  const menu = MenuDocumentSchema.parse(menuRow.document);
  const categories = new Map(menu.items.map((item) => [item.id, item.categoryId]));
  const destinations = new Map<string, Set<string>>();
  if (!cancelling)
    for (const line of s.quote.lines) {
      const matching = enabled.filter((station) =>
        rules.some(
          (rule) =>
            rule.station_id === station.id &&
            (rule.target_type === 'ALL' ||
              (rule.target_type === 'ITEM' && rule.target_id === line.itemId) ||
              (rule.target_type === 'CATEGORY' && rule.target_id === categories.get(line.itemId))),
        ),
      );
      if (matching.length === 0)
        throw new ProductionRoutingError(`Kitchen routing missing for line ${line.lineId}`);
      for (const station of matching) {
        const ids = destinations.get(station.id) ?? new Set<string>();
        ids.add(line.lineId);
        destinations.set(station.id, ids);
      }
    }
  const printers = await trx
    .selectFrom('printers')
    .selectAll()
    .where('location_id', '=', s.locationId)
    .execute();
  const location = await trx
    .selectFrom('locations')
    .select('timezone')
    .where('id', '=', s.locationId)
    .executeTakeFirstOrThrow();
  for (const station of stations) {
    if (paper && station.mode === 'KDS') continue;
    const previousTicket = previousTickets.find((t) => t.station_id === station.id);
    if (previousTicket?.order_revision === s.revision) continue;
    const lineIds = destinations.get(station.id);
    if (!previousTicket && !lineIds) continue;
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
    const order =
      cancelling && previous ? previous : kitchenOrder(s, lineIds ?? new Set(), recipes);
    if (!cancelling && previous && stable(order) === stable(previous)) continue;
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
        status: cancelling ? 'CANCELLED' : 'QUEUED',
        promised_at: s.promise ? new Date(s.promise.promisedAt) : null,
        fired_at: now,
        completed_at: cancelling ? now : null,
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
        if (!old || stable(old) !== stable(line))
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
    if (
      station.mode !== 'KDS' &&
      (paper || (!s.fulfillment.scheduledAt && paperHistory.length === 0))
    ) {
      const primary = printers.find((p) => p.id === station.primary_printer_id);
      const backup = printers.find((p) => p.id === station.backup_printer_id);
      const printer = primary?.enabled ? primary : backup?.enabled ? backup : (primary ?? backup);
      if (!printer)
        throw new ProductionRoutingError(
          `Kitchen routing has no printer for station ${station.id}`,
        );
      const document = kitchenTicket(order, {
        columns: printer.columns,
        station: station.name,
        sentAt: now.toISOString(),
        timeZone: location.timezone,
        ...(s.promise ? { promisedAt: s.promise.promisedAt } : {}),
        ...(previous && !cancelling ? { previous } : {}),
        cancelled: cancelling,
        ...(advance ? { advance: true } : {}),
        ...(advance &&
        cancelling &&
        write.events.some((e) => e.type === 'OrderCancelled' && e.reason === ADVANCE_MOVED_REASON)
          ? { wallMoved: true }
          : {}),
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
    if (!paper)
      await OutboxQueue.enqueue(trx, {
        id: idGen.next(),
        locationId: s.locationId,
        topic: `kitchen.${station.id}`,
        eventType: 'production.changed',
        payload: { ticketId: id, stationId: station.id, orderId: s.id, revision: s.revision, kind },
        availableAt: now,
      });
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
