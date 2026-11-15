import type { CartLine, MenuCombo, MenuDocument, MenuItem } from '@cassidys/contracts';
import type { MenuView } from '../menuView';
import { inSpecial, slotChoices, type ComboSlot } from './lunchSpecials';

/**
 * A lunch special being rung up (or one of its lines being changed): which slot is asked,
 * and what the slots before it were answered with. Nothing is on the order until the last
 * slot is answered; then every line goes on in one change.
 */
export interface LunchFlow {
  comboId: string;
  /** Shared by every line of this special (CartLine.combo.instance). */
  instance: string;
  /** The slot being asked, by its place in the special. */
  slot: number;
  /** One line per slot already answered, tagged with its slot. */
  lines: CartLine[];
  /** The item chosen for this slot (the sandwich, the soda), once chosen. */
  itemId?: string | undefined;
  /** Changing this line of a special on the ticket: only its slot is asked. */
  editLineId?: string | undefined;
  /** The pizza builder has the slot: the sheet steps aside for it. */
  building?: boolean | undefined;
}

/** What the current slot needs next. */
export type LunchStep =
  | { kind: 'done' }
  /** Several items fit: the cashier picks one (tiles). */
  | { kind: 'choose'; slot: ComboSlot; choices: MenuItem[] }
  /** A pizza: the pizza builder, locked to the slot's sizes. */
  | { kind: 'pizza'; slot: ComboSlot; item: MenuItem }
  /** The item's own questions (a sandwich's cheese and side, a soda's flavour). */
  | { kind: 'options'; slot: ComboSlot; item: MenuItem }
  /** Nothing to ask (a fountain soda): the line is made as it is. */
  | { kind: 'plain'; slot: ComboSlot; item: MenuItem }
  /** The menu changed under the flow (the special or the item is gone). */
  | { kind: 'gone' };

export function comboOf(
  menu: MenuDocument,
  flow: Pick<LunchFlow, 'comboId'>,
): MenuCombo | undefined {
  return menu.combos.find((c) => c.id === flow.comboId);
}

export function lunchStep(menu: MenuDocument, view: MenuView, flow: LunchFlow): LunchStep {
  const combo = comboOf(menu, flow);
  if (combo === undefined) return { kind: 'gone' };
  const slot = combo.slots[flow.slot];
  if (slot === undefined) return { kind: 'done' };
  const choices = slotChoices(menu, slot);
  const item =
    flow.itemId === undefined
      ? choices.length === 1
        ? choices[0]
        : undefined
      : choices.find((i) => i.id === flow.itemId);
  if (item === undefined)
    return choices.length === 0 ? { kind: 'gone' } : { kind: 'choose', slot, choices };
  if (item.kind === 'PIZZA') return { kind: 'pizza', slot, item };
  if (view.groups(item).length > 0 || item.variants.length > 1)
    return { kind: 'options', slot, item };
  return { kind: 'plain', slot, item };
}

/** The slot answered with this line: on to the next slot (a new special), its lines kept. */
export function answered(menu: MenuDocument, flow: LunchFlow, line: CartLine): LunchFlow {
  const slot = comboOf(menu, flow)?.slots[flow.slot];
  const tagged = inSpecial(line, {
    comboId: flow.comboId,
    instance: flow.instance,
    slotId: slot?.id ?? '',
  });
  return {
    comboId: flow.comboId,
    instance: flow.instance,
    slot: flow.editLineId === undefined ? flow.slot + 1 : flow.slot,
    lines: [...flow.lines, tagged],
    ...(flow.editLineId === undefined ? {} : { editLineId: flow.editLineId }),
  };
}

/** A plain item's line: one of it, in the slot's only size. */
export function plainLine(item: MenuItem, lineId: string): CartLine | undefined {
  const variant = item.variants[0];
  if (variant === undefined) return undefined;
  return { lineId, itemId: item.id, variantId: variant.id, quantity: 1, modifiers: [] };
}

/** "1 of 3" and the slot's own name, for the sheet's heading. */
export function stepWords(combo: MenuCombo, flow: LunchFlow): string {
  const slot = combo.slots[flow.slot];
  if (flow.editLineId !== undefined) return `Change: ${slot?.name ?? ''}`;
  return `${String(flow.slot + 1)} of ${String(combo.slots.length)}: ${slot?.name ?? ''}`;
}
