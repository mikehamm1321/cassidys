import type {
  CartLine,
  MenuCombo,
  MenuDocument,
  MenuItem,
  OrderEditEvent,
} from '@cassidys/contracts';
import { ApiError } from '../../api';
import type { LocalOrder } from '../../outbox/types';

/**
 * The lunch specials (owner, 2026-11-14, the trifold flyer) on the order screen: which ones the
 * sheet offers, when, and what a special is made of. Display only: the hub prices a special
 * and is the judge of its window (packages/pricing combos.ts); nothing here is a price.
 */

export type ComboSlot = MenuCombo['slots'][number];

/** One tile of the Lunch specials sheet. */
export interface LunchTile {
  comboId: string;
  /** "Personal pizza and soda" (the sheet's title already says lunch special). */
  label: string;
  /** The menu's own price for the special (the flyer price), as the owner set it. */
  priceCents: number;
  /** Why it cannot be chosen now; absent when it can. */
  disabledReason?: string | undefined;
}

const DAY_ORDER = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;
const DAY_NAMES: Readonly<Record<string, string>> = {
  MON: 'Monday',
  TUE: 'Tuesday',
  WED: 'Wednesday',
  THU: 'Thursday',
  FRI: 'Friday',
  SAT: 'Saturday',
  SUN: 'Sunday',
};
const SHORT_DAYS: Readonly<Record<string, string>> = {
  Mon: 'MON',
  Tue: 'TUE',
  Wed: 'WED',
  Thu: 'THU',
  Fri: 'FRI',
  Sat: 'SAT',
  Sun: 'SUN',
};

/** The combos this order may take: on, and offered on its channel. */
export function offeredSpecials(menu: MenuDocument, channel: string): MenuCombo[] {
  return menu.combos.filter(
    (c) => c.active && (c.channels === undefined || c.channels.includes(channel as never)),
  );
}

/** "Lunch special: Personal pizza and soda" to "Personal pizza and soda" for the tile. */
export function tileLabel(name: string): string {
  const short = name.replace(/^lunch special:\s*/i, '');
  return short === '' ? name : short.charAt(0).toUpperCase() + short.slice(1);
}

function localDayAndTime(at: Date, timeZone: string): { day: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  return { day: SHORT_DAYS[get('weekday')] ?? '', time: `${get('hour')}:${get('minute')}` };
}

/**
 * The engine's window rule (pricing time.ts `inDailyWindow`), mirrored for the display only
 * (browser apps do not import the engine): the days, then the time from the start until the
 * end, not at it. A window past midnight belongs to the day it started, and the small hours
 * of a listed day are the night before (Friday 01:00 is Thursday night). The hub decides
 * again when the special is added.
 */
export function inSpecialWindow(combo: MenuCombo, at: Date, timeZone: string): boolean {
  const { day, time } = localDayAndTime(at, timeZone);
  const onDay = (d: string) =>
    combo.days === undefined || combo.days.length === 0 || combo.days.includes(d as never);
  const start = combo.startTime;
  const end = combo.endTime;
  if (start !== undefined && end !== undefined && end < start) {
    if (time >= start) return onDay(day);
    const before = DAY_ORDER[(DAY_ORDER.indexOf(day as (typeof DAY_ORDER)[number]) + 6) % 7] ?? day;
    return time < end && onDay(before);
  }
  if (!onDay(day)) return false;
  if (start !== undefined && time < start) return false;
  if (end !== undefined && time >= end) return false;
  return true;
}

/** "16:00" to "4pm", "11:30" to "11:30am". */
function clockWords(time: string): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour)}${m === 0 ? '' : `:${String(m).padStart(2, '0')}`}${h < 12 ? 'am' : 'pm'}`;
}

/** "Monday to Friday, 11am to 4pm", from the special's own days and times. */
export function windowWords(combo: MenuCombo): string {
  const days = combo.days ?? [];
  const sorted = DAY_ORDER.filter((d) => days.includes(d));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const run =
    first !== undefined &&
    last !== undefined &&
    DAY_ORDER.indexOf(last) - DAY_ORDER.indexOf(first) === sorted.length - 1;
  const dayText =
    sorted.length === 0 || sorted.length === 7
      ? 'Every day'
      : sorted.length === 1 || !run
        ? sorted.map((d) => DAY_NAMES[d] ?? d).join(', ')
        : `${DAY_NAMES[first] ?? first} to ${DAY_NAMES[last] ?? last}`;
  const { startTime: start, endTime: end } = combo;
  const timeText =
    start !== undefined && end !== undefined
      ? `${clockWords(start)} to ${clockWords(end)}`
      : start !== undefined
        ? `from ${clockWords(start)}`
        : end !== undefined
          ? `until ${clockWords(end)}`
          : '';
  return timeText === '' ? dayText : `${dayText}, ${timeText}`;
}

/** The menu items a slot takes, in the slot's order, then its categories' items. */
export function slotChoices(menu: MenuDocument, slot: ComboSlot): MenuItem[] {
  const byId = slot.eligibleItemIds
    .map((id) => menu.items.find((i) => i.id === id))
    .filter((i): i is MenuItem => i !== undefined);
  const byCategory = menu.items.filter(
    (i) => slot.eligibleCategoryIds.includes(i.categoryId) && !byId.includes(i),
  );
  return [...byId, ...byCategory]
    .filter((i) => i.active)
    .map((i) => forSlot(i, slot))
    .filter((i) => i.variants.length > 0);
}

/** The item as the slot takes it: only the sizes it allows (the lunch pizza: Personal). */
export function forSlot(item: MenuItem, slot: ComboSlot): MenuItem {
  const keys = slot.sizeKeys;
  const taken =
    keys === undefined
      ? item
      : { ...item, variants: item.variants.filter((v) => keys.includes(v.sizeKey)) };
  // Q-80: with every size the slot takes sold out today, the choice is sold out too.
  const inStock = taken.variants.some((v) => v.available !== false);
  return taken.available && !inStock && taken.variants.length > 0
    ? { ...taken, available: false }
    : taken;
}

/** The menu's surcharge for this choice in the slot ("+$1.00" for the pastrami), if any. */
export function upgradeCents(slot: ComboSlot, item: MenuItem): number {
  const upgrade =
    slot.upgrades.find((u) => u.itemId === item.id) ??
    slot.upgrades.find((u) => u.categoryId === item.categoryId);
  return upgrade?.extraCents ?? 0;
}

/**
 * Whether a line fits the slot as the engine checks it (item or category, size); a split
 * pizza is never the special's. The builder can still offer a specialty or another size:
 * this catches it before the hub refuses it.
 */
export function fitsSlot(menu: MenuDocument, slot: ComboSlot, line: CartLine): boolean {
  if (line.sections !== undefined) return false;
  const item = menu.items.find((i) => i.id === line.itemId);
  if (item === undefined) return false;
  const itemOk =
    slot.eligibleItemIds.includes(item.id) || slot.eligibleCategoryIds.includes(item.categoryId);
  const sizeKey = item.variants.find((v) => v.id === line.variantId)?.sizeKey;
  const sizeOk =
    slot.sizeKeys === undefined || (sizeKey !== undefined && slot.sizeKeys.includes(sizeKey));
  return itemOk && sizeOk;
}

/** Why a special cannot be chosen now: outside its window, or something in it is sold out. */
export function lunchTiles(
  menu: MenuDocument,
  channel: string,
  at: Date,
  timeZone: string,
): LunchTile[] {
  return offeredSpecials(menu, channel).map((combo) => {
    const soldOut = combo.slots.find((s) => !slotChoices(menu, s).some((i) => i.available));
    const reason = !inSpecialWindow(combo, at, timeZone)
      ? windowWords(combo)
      : soldOut !== undefined
        ? `Sold out: ${soldOut.name}`
        : undefined;
    return {
      comboId: combo.id,
      label: tileLabel(combo.name),
      priceCents: combo.priceCents,
      ...(reason === undefined ? {} : { disabledReason: reason }),
    };
  });
}

/** A line as part of a special: tagged with its slot, and one each (the engine's rule). */
export function inSpecial(
  line: CartLine,
  tag: { comboId: string; instance: string; slotId: string },
): CartLine {
  return { ...line, quantity: 1, combo: { ...tag } };
}

/** The key of one special on the order: its combo and instance. */
export const specialKey = (tag: { comboId: string; instance: string }): string =>
  `${tag.comboId}\u0000${tag.instance}`;

/** Every line of one special, in the order they are on the ticket. */
export function specialLines(order: LocalOrder, key: string): CartLine[] {
  return order.cart.lines.filter((l) => l.combo !== undefined && specialKey(l.combo) === key);
}

/** The whole special off the order, in one change; the hub decides who may (sent orders). */
export function removeSpecialEvents(
  order: LocalOrder,
  key: string,
  sent: boolean,
): OrderEditEvent[] {
  return specialLines(order, key).map((l) => ({
    type: 'LineVoided',
    lineId: l.lineId ?? '',
    reason: sent ? 'removed after sending' : 'removed before sending',
  }));
}

/**
 * The hub refused a change because of a special (outside its hours, a line that does not fit):
 * its own words, so the cashier can tell the customer. Undefined for any other refusal.
 */
export function comboRefusal(error: unknown): string | undefined {
  if (!(error instanceof ApiError) || error.code !== 'ORDER_NOT_PRICEABLE') return undefined;
  const errors = (error.details as { errors?: unknown } | undefined)?.errors;
  if (!Array.isArray(errors)) return undefined;
  const messages = (errors as { code?: unknown; message?: unknown }[])
    .filter((e) => e.code === 'COMBO_INVALID' && typeof e.message === 'string')
    .map((e) => e.message as string);
  return messages.length === 0 ? undefined : [...new Set(messages)].join('. ');
}
