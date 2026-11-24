import type { MenuDocument } from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { menuChecksum, MenuStore, validateMenuDocument } from './store';

/**
 * R-100 (2026-11-23): the first menu of a hub. `hub:setup` put a location, an owner, printers
 * and recipes on a production hub, but no menu: that came only from the development seed and
 * the menu update, which both refuse production. This loads a menu file once.
 *
 * It never changes a menu that is there: a hub with a published menu, or with a draft someone
 * started in the back office, is refused untouched. Run again with the file it loaded, it
 * changes nothing. Later changes are made in the back office.
 */

/** The location written in the shipped file: a marker; the hub's own location replaces it. */
export const FIRST_MENU_FILE_LOCATION = 'set-by-hub-setup';

export class FirstMenuRefused extends Error {
  override readonly name = 'FirstMenuRefused';
  constructor(
    readonly reason: 'HAS_MENU' | 'HAS_DRAFT',
    message: string,
  ) {
    super(message);
  }
}

export interface FirstMenuResult {
  status: 'LOADED' | 'ALREADY_LOADED';
  version: number;
  /** What the hub has now, in plain lines for whoever ran the command. */
  lines: string[];
}

const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;
const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
const percent = (bps: number): string => `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`;

/** A loaded menu in plain lines: what it is called, how much is in it, hours, tax, delivery. */
export function describeMenu(doc: MenuDocument): string[] {
  const lines = [
    `Menu: ${doc.name ?? '(no name)'}`,
    `${String(doc.categories.length)} categories, ${String(doc.items.length)} items, ${String(doc.modifiers.length)} toppings and choices, ${String(doc.combos.length)} specials, ${String(doc.coupons.length)} coupons`,
    `Tax: ${doc.taxCategories.map((t) => `${t.name} ${percent(t.rateBps)}`).join(', ')}`,
  ];
  const hours = DAYS.flatMap((day) => {
    const ranges = doc.hours[day];
    if (ranges === undefined) return [];
    const open = ranges.map((r) => `${r.open}–${r.close}`).join(' and ');
    return [`${day} ${ranges.length === 0 ? 'closed' : open}`];
  });
  lines.push(
    hours.length === 0
      ? 'Opening hours: none, so the website and the phone agent take orders at any hour.'
      : `Opening hours: ${hours.join(', ')}`,
  );
  const last = DAYS.flatMap((day) => {
    const limit = doc.lastOrder[day];
    if (limit === undefined) return [];
    const delivery = limit.delivery === undefined ? '' : ` (delivery ${limit.delivery})`;
    return [`${day} ${limit.allOrders}${delivery}`];
  });
  if (last.length > 0) lines.push(`Last orders: ${last.join(', ')}`);
  const on = doc.delivery.zones.filter((z) => z.active);
  const off = doc.delivery.zones.filter((z) => !z.active);
  const taxed = `The delivery fee is ${doc.delivery.feeTaxable ? 'taxed' : 'not taxed'}.`;
  if (on.length === 0) {
    lines.push(
      `Delivery: no delivery area yet, so delivery orders are refused until one is drawn in the back office (Editor, Delivery). ${taxed}`,
    );
  } else {
    const areas = on
      .map(
        (z) => `${z.name} (fee ${dollars(z.feeCents)}, minimum ${dollars(z.minimumSubtotalCents)})`,
      )
      .join(', ');
    const switchedOff =
      off.length === 0 ? '' : `; switched off: ${off.map((z) => z.name).join(', ')}`;
    lines.push(`Delivery: ${areas}${switchedOff}. ${taxed}`);
  }
  if (doc.status === 'placeholder')
    lines.push('Prices are marked "placeholder": the owner has not confirmed every price yet.');
  return lines;
}

export interface LoadFirstMenuInput {
  locationId: string;
  /** The file's content, as read: checked here, so anything may be handed in. */
  document: unknown;
  /** The file's name, for the note on the published version. */
  source: string;
  clock: Clock;
  ids: IdGen;
}

/**
 * Load `document` as the hub's first menu. Throws `MenuValidationError` for a file that is
 * not a menu (nothing saved) and `FirstMenuRefused` for a hub that has a menu or a draft.
 */
export async function loadFirstMenu(db: Db, input: LoadFirstMenuInput): Promise<FirstMenuResult> {
  // The location in the file is whoever exported it; this hub's own is the one that counts.
  const raw: unknown =
    typeof input.document === 'object' && input.document !== null && !Array.isArray(input.document)
      ? { ...input.document, locationId: input.locationId }
      : input.document;
  const document = validateMenuDocument(raw);
  const checksum = menuChecksum(document);
  const store = new MenuStore(db, input.clock, input.ids);

  const published = await store.getLatestPublished(input.locationId);
  if (published !== undefined) {
    if (published.checksum === checksum)
      return {
        status: 'ALREADY_LOADED',
        version: published.version,
        lines: describeMenu(published.document),
      };
    throw new FirstMenuRefused(
      'HAS_MENU',
      `This hub already has a menu (version ${String(published.version)}). Nothing was changed: a menu is changed in the back office (Editor, then Changes).`,
    );
  }

  // A draft and nothing published: someone started a menu by hand, or an earlier run of this
  // saved the file and stopped before publishing. Only the second may be finished here.
  const draft = await store.getDraft(input.locationId);
  if (draft !== undefined && menuChecksum(draft.document) !== checksum)
    throw new FirstMenuRefused(
      'HAS_DRAFT',
      'This hub has a menu draft that was started in the back office and never published. Nothing was changed: publish that draft in the back office (Changes), or load the file on a hub with no draft.',
    );
  // A draft that appeared, or changed, since the look above is a conflict, never overwritten.
  const saved =
    draft ?? (await store.saveDraft(input.locationId, document, { expectedRevision: 0 }));
  const version = await store.publish(input.locationId, {
    expectedRevision: saved.revision,
    notes: `First menu, loaded by hub:setup menu from ${input.source}`,
  });
  return { status: 'LOADED', version: version.version, lines: describeMenu(version.document) };
}
