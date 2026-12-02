import { groupApplies, type CartLine, type MenuDocument } from '@cassidys/contracts';

/**
 * Pure helpers for the storefront (M8-T03b): what to show of the menu and how a customer's
 * choices become a cart line. No prices are worked out here: every amount on screen comes
 * from the ordering service's quote (ADR-0004).
 */

/** The menu as customers get it: no coupon codes, policies or notes. */
export type Menu = Omit<MenuDocument, 'coupons' | 'policies' | 'notes'>;
export type MenuItem = Menu['items'][number];
export type Variant = MenuItem['variants'][number];
export type Group = Menu['modifierGroups'][number];
export type Modifier = Menu['modifiers'][number];
export type HalfPortion = 'WHOLE' | 'LEFT' | 'RIGHT';

export interface Pick {
  modifierId: string;
  portion: HalfPortion;
}

/** What the customer has chosen for one item, before it becomes a cart line. */
export interface Selection {
  itemId: string;
  variantId: string;
  /**
   * False until the customer taps a size on an item that comes in more than one (D-9):
   * `variantId` is then only the size whose choices are shown, and nothing is priced or
   * added. An item with one size has nothing to choose.
   */
  sizeChosen: boolean;
  quantity: number;
  /** Choices per modifier group, in the order they were made. */
  picks: Record<string, Pick[]>;
  /** Toppings a specialty comes with that the customer does not want. */
  removed: string[];
  note: string;
}

/** Categories with what can be ordered online in each, in menu order; empty ones are left out. */
export function sections(menu: Menu): { id: string; name: string; items: MenuItem[] }[] {
  return menu.categories
    .filter((c) => c.active)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((c) => ({
      id: c.id,
      name: c.name,
      items: menu.items
        .filter(
          (i) =>
            i.categoryId === c.id &&
            i.active &&
            (i.channels === undefined || i.channels.includes('WEB')),
        )
        .sort((a, b) => a.sortOrder - b.sortOrder),
    }))
    .filter((c) => c.items.length > 0);
}

/** Q-80: whether a size can be ordered today (an absent flag means in stock). */
export const sizeInStock = (variant: Variant): boolean => variant.available !== false;

/** Whether the item can be ordered today: in stock, in at least one size. */
export const itemInStock = (item: MenuItem): boolean =>
  item.available && item.variants.some(sizeInStock);

/**
 * The first size in menu order that is in stock (else the first). Every item has at least
 * one size (the menu schema requires it).
 */
function firstVariant(item: MenuItem): Variant {
  const sorted = item.variants.slice().sort((x, y) => x.sortOrder - y.sortOrder);
  const first = sorted.find(sizeInStock) ?? sorted[0];
  if (first === undefined) throw new Error(`${item.name} has no size`);
  return first;
}

export const variantOf = (item: MenuItem, variantId: string): Variant =>
  item.variants.find((v) => v.id === variantId) ?? firstVariant(item);

/** The quote's notes about toppings the shop leaves off because they are sold out today. */
export const soldOutNotes = (warnings: readonly string[] | undefined): string[] =>
  // An older ordering service may send a quote without the list.
  (warnings ?? []).filter((w) => w.includes('sold out'));

/** The lowest price an item starts at, for the menu list. */
export const fromCents = (item: MenuItem): number => {
  const inStock = item.variants.filter(sizeInStock);
  return Math.min(...(inStock.length > 0 ? inStock : item.variants).map((v) => v.priceCents));
};

export function groupsOf(menu: Menu, item: MenuItem): Group[] {
  return item.modifierGroupIds
    .map((id) => menu.modifierGroups.find((g) => g.id === id))
    .filter((g): g is Group => g !== undefined)
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/**
 * The groups asked as the customer has chosen so far: a group with `requiresModifierIds`
 * (a sandwich's dressing, asked with a side salad) only when one of those is picked. The
 * same rule as the shop's (`groupApplies`); a group not asked is not shown, not required
 * and not sent.
 */
export function askedGroupsOf(menu: Menu, item: MenuItem, selection: Selection): Group[] {
  const chosen = Object.values(selection.picks).flatMap((picks) => picks.map((p) => p.modifierId));
  return groupsOf(menu, item).filter((g) => groupApplies(g, chosen));
}

/** The choices of a group offered on this size, without what the item already comes with. */
export function optionsFor(menu: Menu, item: MenuItem, variant: Variant, group: Group): Modifier[] {
  const included = new Set(item.recipe?.includedModifierIds ?? []);
  return group.modifierIds
    .map((id) => menu.modifiers.find((m) => m.id === id))
    .filter(
      (m): m is Modifier =>
        m !== undefined &&
        m.active &&
        !included.has(m.id) &&
        (m.sizeKeys === undefined || m.sizeKeys.includes(variant.sizeKey)),
    );
}

/** What a specialty comes with, by name, for "comes with" and "no ..." choices. */
export function includedOf(menu: Menu, item: MenuItem): Modifier[] {
  return (item.recipe?.includedModifierIds ?? [])
    .map((id) => menu.modifiers.find((m) => m.id === id))
    .filter((m): m is Modifier => m !== undefined);
}

export function initialSelection(menu: Menu, item: MenuItem): Selection {
  const variant = firstVariant(item);
  const picks: Selection['picks'] = {};
  for (const group of groupsOf(menu, item)) {
    // Only defaults this size offers and that are in stock: one that is not shown or is
    // sold out today must not fill a place (the kitchen is told to leave it off).
    const offered = new Set(
      optionsFor(menu, item, variant, group)
        .filter((m) => m.available)
        .map((m) => m.id),
    );
    picks[group.id] = group.defaultModifierIds
      .filter((modifierId) => offered.has(modifierId))
      .map((modifierId) => ({ modifierId, portion: 'WHOLE' }));
  }
  return {
    itemId: item.id,
    variantId: variant.id,
    sizeChosen: item.variants.length <= 1,
    quantity: 1,
    picks,
    removed: [],
    note: '',
  };
}

/** Whether a topping can go on one half: a splittable size, a portionable group and topping. */
export const canHalve = (variant: Variant, group: Group, modifier: Modifier): boolean =>
  variant.allowsSections && group.portionable && modifier.allowsPortions;

/**
 * An optional group whose every choice is a default: what the item comes with, which the
 * customer can only take off. The same rule as the POS's `isComesWith`.
 */
export function isComesWith(group: Group): boolean {
  return (
    group.minSelect === 0 &&
    group.defaultModifierIds.length > 0 &&
    group.modifierIds.every((id) => group.defaultModifierIds.includes(id))
  );
}

/** The words after a group's name on the item page ("choose one", "add any"...). */
export function groupHint(group: Group): string {
  // Included at no charge, so never worded like extras to buy.
  if (isComesWith(group)) return 'included, uncheck to leave off';
  if (group.minSelect > 0) return 'choose one';
  if (group.maxSelect === 1) return 'optional';
  if (group.maxSelect !== null) return `up to ${String(group.maxSelect)}`;
  return 'add any';
}

/**
 * Tap a choice. One-of groups swap (and a required one cannot be emptied); other groups
 * add or take off, and refuse one more than the group allows.
 */
export function toggle(selection: Selection, group: Group, modifierId: string): Selection {
  const current = selection.picks[group.id] ?? [];
  const has = current.some((p) => p.modifierId === modifierId);
  let next: Pick[];
  if (group.maxSelect === 1)
    next = has && group.minSelect === 0 ? [] : [{ modifierId, portion: 'WHOLE' }];
  else if (has) next = current.filter((p) => p.modifierId !== modifierId);
  else if (group.maxSelect !== null && current.length >= group.maxSelect) return selection;
  else next = [...current, { modifierId, portion: 'WHOLE' }];
  return { ...selection, picks: { ...selection.picks, [group.id]: next } };
}

export function setPortion(
  selection: Selection,
  groupId: string,
  modifierId: string,
  portion: HalfPortion,
): Selection {
  return {
    ...selection,
    picks: {
      ...selection.picks,
      [groupId]: (selection.picks[groupId] ?? []).map((p) =>
        p.modifierId === modifierId ? { ...p, portion } : p,
      ),
    },
  };
}

/** Another size: keep what that size still offers; halves go back to whole where it has none. */
export function withVariant(
  menu: Menu,
  item: MenuItem,
  selection: Selection,
  variantId: string,
): Selection {
  const variant = variantOf(item, variantId);
  const picks: Selection['picks'] = {};
  for (const group of groupsOf(menu, item)) {
    const offered = new Map(optionsFor(menu, item, variant, group).map((m) => [m.id, m]));
    picks[group.id] = (selection.picks[group.id] ?? [])
      .filter((p) => offered.has(p.modifierId))
      .map((p) => {
        const modifier = offered.get(p.modifierId);
        return modifier !== undefined && canHalve(variant, group, modifier)
          ? p
          : { ...p, portion: 'WHOLE' as const };
      });
  }
  return { ...selection, variantId: variant.id, sizeChosen: true, picks };
}

/** The required choices still open, by group name, to say what is missing before adding. */
export function missing(menu: Menu, item: MenuItem, selection: Selection): string[] {
  return [
    ...(selection.sizeChosen ? [] : ['A size']),
    ...askedGroupsOf(menu, item, selection)
      .filter((g) => (selection.picks[g.id] ?? []).length < g.minSelect)
      .map((g) => g.name),
  ];
}

/**
 * The cart line the service prices. A group's own default is not sent (the engine assumes
 * it); what the item comes with and the customer took off is sent as REMOVE.
 */
export function toCartLine(
  menu: Menu,
  item: MenuItem,
  selection: Selection,
  lineId: string,
): CartLine {
  const modifiers: CartLine['modifiers'] = [];
  // A group not asked (the dressing once the side is chips) sends nothing, its picks kept
  // only so they come back if the customer picks the salad again.
  for (const group of askedGroupsOf(menu, item, selection)) {
    const picks = selection.picks[group.id] ?? [];
    // What the item comes with (wave 19: a sandwich's lettuce, tomato, mayo, mustard): only
    // what the customer unchecked goes, as a REMOVE, so the kitchen prints NO MAYO (as the POS).
    if (isComesWith(group)) {
      for (const modifierId of group.defaultModifierIds)
        if (!picks.some((p) => p.modifierId === modifierId))
          modifiers.push({ modifierId, action: 'REMOVE', portion: 'WHOLE', quantity: 1 });
      continue;
    }
    const onlyDefaults =
      picks.length === group.defaultModifierIds.length &&
      picks.every((p) => p.portion === 'WHOLE' && group.defaultModifierIds.includes(p.modifierId));
    if (onlyDefaults) continue;
    // Nothing picked where the group has a default: say so, or the default comes back.
    if (picks.length === 0)
      for (const modifierId of group.defaultModifierIds)
        modifiers.push({ modifierId, action: 'REMOVE', portion: 'WHOLE', quantity: 1 });
    for (const p of picks)
      modifiers.push({ modifierId: p.modifierId, action: 'ADD', portion: p.portion, quantity: 1 });
  }
  for (const modifierId of selection.removed)
    modifiers.push({ modifierId, action: 'REMOVE', portion: 'WHOLE', quantity: 1 });
  const note = selection.note.trim();
  return {
    lineId,
    itemId: item.id,
    variantId: selection.variantId,
    quantity: selection.quantity,
    modifiers,
    ...(note === '' ? {} : { note: note.slice(0, 200) }),
  };
}

const PORTION_WORD: Record<string, string> = {
  LEFT: 'left half: ',
  RIGHT: 'right half: ',
  WHOLE: '',
};

/**
 * A cart line's choices in the menu's own words ("Pan crust, no Mushroom, left half:
 * Pepperoni"). From the customer's choices, not from the kitchen's shorthand.
 */
export function describeChoices(menu: Menu, line: CartLine): string {
  const name = (id: string) => menu.modifiers.find((m) => m.id === id)?.name ?? id;
  return line.modifiers
    .map((m) =>
      m.action === 'REMOVE'
        ? `no ${name(m.modifierId)}`
        : `${PORTION_WORD[m.portion] ?? ''}${name(m.modifierId)}`,
    )
    .join(', ');
}

/** The item and size of a cart line by name, for when the shop has not priced it yet. */
export function lineTitle(menu: Menu, line: CartLine): string {
  const item = menu.items.find((i) => i.id === line.itemId);
  if (item === undefined) return 'Item';
  const variant = item.variants.find((v) => v.id === line.variantId);
  return item.variants.length > 1 && variant !== undefined
    ? `${variant.name} ${item.name}`
    : item.name;
}

/** A US phone number as the shop stores it (+1 and ten digits), or null when it is not one. */
export function toE164(input: string): string | null {
  const digits = input.replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return ten.length === 10 && /^[2-9]/.test(ten) ? `+1${ten}` : null;
}

// ---- Ordering for later (M8-T06b) ---------------------------------------------------------

type Day = 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';
const DAYS: Record<string, Day> = {
  Mon: 'MON',
  Tue: 'TUE',
  Wed: 'WED',
  Thu: 'THU',
  Fri: 'FRI',
  Sat: 'SAT',
  Sun: 'SUN',
};
const BEFORE: Record<Day, Day> = {
  MON: 'SUN',
  TUE: 'MON',
  WED: 'TUE',
  THU: 'WED',
  FRI: 'THU',
  SAT: 'FRI',
  SUN: 'SAT',
};

/** A moment as the shop's clock shows it: weekday, HH:MM (24-hour) and YYYY-MM-DD. */
export function shopLocal(
  atMs: number,
  timeZone: string,
): { day: Day; time: string; date: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(atMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    day: DAYS[get('weekday')] ?? 'MON',
    time: `${get('hour')}:${get('minute')}`,
    date: `${get('year')}-${get('month')}-${get('day')}`,
  };
}

/**
 * Whether the shop is open at a local time, by the hours on its menu: the same rule the
 * shop's own engine uses (a range that closes before it opens runs past midnight). No hours
 * on the menu means no limit. This only decides what to offer; the shop checks every order.
 */
export function openAt(hours: Menu['hours'], local: { day: Day; time: string }): boolean {
  if (Object.keys(hours).length === 0) return true;
  // A range past midnight covers its own day from opening on; the small hours of a day
  // belong to the day before (the last line).
  const within = (time: string, open: string, close: string) =>
    close > open ? time >= open && time < close : time >= open;
  if ((hours[local.day] ?? []).some((r) => within(local.time, r.open, r.close))) return true;
  return (hours[BEFORE[local.day]] ?? []).some((r) => r.close < r.open && local.time < r.close);
}

/** The business-day cut-off: before it, an order belongs to the night before. */
const CUT_OFF = '04:00';

function clockText(time: string): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  return `${String(h % 12 === 0 ? 12 : h % 12)}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

/**
 * The shop's own sentence when a local time is past the last-order time for this order type
 * ("We stop taking delivery orders at 9:00 pm"), else undefined. The same rule the shop's
 * engine uses: until the time, not at it; before 04:00 is the night before. This only decides
 * what to tell the customer and which times to offer; the shop checks every order.
 */
export function lastOrderSentence(
  lastOrder: Menu['lastOrder'] | undefined,
  local: { day: Day; time: string },
  type: 'PICKUP' | 'DELIVERY',
): string | undefined {
  if (lastOrder === undefined) return undefined;
  const entry = lastOrder[local.time < CUT_OFF ? BEFORE[local.day] : local.day];
  if (entry === undefined) return undefined;
  const delivery =
    type === 'DELIVERY' && entry.delivery !== undefined && entry.delivery < entry.allOrders;
  const limit = delivery && entry.delivery !== undefined ? entry.delivery : entry.allOrders;
  const rank = (t: string) => (t < CUT_OFF ? `1${t}` : `0${t}`);
  if (rank(local.time) < rank(limit)) return undefined;
  return `We stop taking ${delivery ? 'delivery ' : ''}orders at ${clockText(limit)}`;
}

export interface TimeSlot {
  /** The moment, as the service wants it. */
  iso: string;
  /** "Today 6:30 PM", "Tomorrow 11:00 AM", in the shop's own time. */
  label: string;
}

const QUARTER_MS = 15 * 60_000;

/**
 * The times a customer may pick for a later order: every quarter hour from half an hour
 * from now, while the shop is open, through tomorrow. With no hours on the menu only the
 * next eight hours are offered (nobody knows when the shop opens), unless there are last-order
 * times: then the whole of today and tomorrow, minus the times past a last-order time.
 */
export function timeSlots(
  nowMs: number,
  hours: Menu['hours'],
  timeZone: string,
  limits?: { lastOrder: Menu['lastOrder'] | undefined; type: 'PICKUP' | 'DELIVERY' },
): TimeSlot[] {
  const today = shopLocal(nowMs, timeZone).date;
  const noHours =
    Object.keys(hours).length === 0 && Object.keys(limits?.lastOrder ?? {}).length === 0;
  const first = Math.ceil((nowMs + 30 * 60_000) / QUARTER_MS) * QUARTER_MS;
  const last = nowMs + (noHours ? 8 : 36) * 60 * 60_000;
  const slots: TimeSlot[] = [];
  let tomorrow: string | null = null;
  for (let at = first; at <= last && slots.length < 120; at += QUARTER_MS) {
    const local = shopLocal(at, timeZone);
    if (local.date !== today) {
      tomorrow ??= local.date;
      // Today and tomorrow only: a later day is a phone call.
      if (local.date !== tomorrow) break;
    }
    if (!openAt(hours, local)) continue;
    if (
      limits !== undefined &&
      lastOrderSentence(limits.lastOrder, local, limits.type) !== undefined
    )
      continue;
    slots.push({ iso: new Date(at).toISOString(), label: slotLabel(at, nowMs, timeZone) });
  }
  return slots;
}

/** "Today 6:30 PM" or "Tomorrow 11:00 AM" (a weekday name further out), in the shop's time. */
export function slotLabel(atMs: number, nowMs: number, timeZone: string): string {
  const local = shopLocal(atMs, timeZone);
  const today = shopLocal(nowMs, timeZone).date;
  const next = shopLocal(nowMs + 24 * 60 * 60_000, timeZone).date;
  const [hour = '0', minute = '00'] = local.time.split(':');
  const h = Number(hour);
  const clock = `${String(h % 12 === 0 ? 12 : h % 12)}:${minute} ${h < 12 ? 'AM' : 'PM'}`;
  const day =
    local.date === today
      ? 'Today'
      : local.date === next
        ? 'Tomorrow'
        : new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long' }).format(new Date(atMs));
  return `${day} ${clock}`;
}
