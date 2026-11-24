import { useMemo, useState } from 'react';
import {
  groupApplies,
  type CartLine,
  type CartModifier,
  type MenuItem,
  type MenuModifierGroup,
  type MenuVariant,
} from '@cassidys/contracts';
import { MAX_NOTE_LENGTH } from '../builder/state';
import { newLineId } from './lineId';
import type { MenuView } from './menuView';

/** What is picked in each group, by group id. */
export type Chosen = Readonly<Record<string, readonly string[]>>;

/**
 * One question on the centre panel. Each group up to the last forced one is its own step, in
 * menu order (owner, 2026-11-13: cheese, then chips or salad, then the salad's dressing); the
 * optional groups after it, with the sizes, share the last page ("rest").
 */
export type OptionStep =
  | { kind: 'group'; key: string; group: MenuModifierGroup }
  | { kind: 'rest'; key: 'rest'; groups: MenuModifierGroup[]; sizes: boolean };

/** The groups asked for these picks: a conditional group only when `groupApplies` says so. */
export function applicableGroups(groups: readonly MenuModifierGroup[], chosen: Chosen) {
  const picked = Object.values(chosen).flat();
  return groups.filter((g) => groupApplies(g, picked));
}

/**
 * A group that no longer applies loses its answer (the side changed back to chips: the
 * dressing goes), repeated until nothing changes, so a chain of conditions settles too.
 */
export function dropInapplicable(groups: readonly MenuModifierGroup[], chosen: Chosen): Chosen {
  let next = chosen;
  for (;;) {
    const picked = Object.values(next).flat();
    const stale = groups.find((g) => (next[g.id]?.length ?? 0) > 0 && !groupApplies(g, picked));
    if (stale === undefined) return next;
    next = { ...next, [stale.id]: [] };
  }
}

/** The steps for the applicable groups (already in menu order). */
export function optionSteps(active: readonly MenuModifierGroup[], sizes: boolean): OptionStep[] {
  let lastForced = -1;
  active.forEach((g, i) => {
    if (g.minSelect > 0) lastForced = i;
  });
  const steps: OptionStep[] = active
    .slice(0, lastForced + 1)
    .map((group) => ({ kind: 'group', key: group.id, group }));
  const rest = active.slice(lastForced + 1);
  if (rest.length > 0 || sizes) steps.push({ kind: 'rest', key: 'rest', groups: rest, sizes });
  return steps;
}

/**
 * The words beside a step's name, from the group's own limits (wave 18: the Pizza Sandwich's
 * optional cheese said "pick one" while Next was already lit).
 */
export function choiceHint(group: Pick<MenuModifierGroup, 'minSelect' | 'maxSelect'>): string {
  const { minSelect: min, maxSelect: max } = group;
  if (min <= 0) {
    if (max === 1) return 'optional, pick one or press Next';
    if (max === null) return 'optional, pick any or press Next';
    return `up to ${String(max)}`;
  }
  if (max === 1) return 'pick one';
  if (max === null) return `pick at least ${String(min)}`;
  if (max === min) return `pick ${String(min)}`;
  return `pick at least ${String(min)}, up to ${String(max)}`;
}

/** How a step's answers sit in its band. */
export interface StepGridShape {
  columns: number;
  rows: number;
  /** Too many for big tiles: the dense seven-by-three grid of the last page. */
  dense: boolean;
}

/**
 * A step's tiles fill the band (wave 18): one row across for up to five answers, two rows
 * from six, and the dense grid only past what two rows of seven can hold.
 */
export function stepGridShape(count: number): StepGridShape {
  if (count <= 5) return { columns: Math.max(1, count), rows: 1, dense: false };
  if (count <= 14) return { columns: Math.ceil(count / 2), rows: 2, dense: false };
  return { columns: 7, rows: 3, dense: true };
}

/** The last page's dense grid: seven across, at most three rows before it pages. */
export const REST_GRID_COLUMNS = 7;
export const REST_GRID_MAX_ROWS = 3;

/**
 * How many rows the last page's choices (extras, sizes) reserve (N-10, 2026-11-24). Alone on
 * the page they keep the three rows they always had. Sharing it with a "Comes with" band, they
 * reserve only the rows their tiles need (nine extras: two), so at the shop's 1024 by 768
 * every extra and every comes-with tile is in view; past three rows the grid pages as before.
 */
export function restGridRows(count: number, sharesPageWithComesWith: boolean): number {
  if (!sharesPageWithComesWith) return REST_GRID_MAX_ROWS;
  return Math.min(REST_GRID_MAX_ROWS, Math.max(1, Math.ceil(count / REST_GRID_COLUMNS)));
}

/**
 * What the item comes with (wave 19: a meat sandwich's lettuce, tomato, mayo and mustard): an
 * optional group whose every choice is a default. Its choices start on and are only ever taken
 * off; the line carries a REMOVE for each one taken off (the kitchen prints "NO MAYO"), never
 * an ADD. Decided from the menu's data, so an owner's own group of this shape works the same.
 */
export function isComesWith(
  group: Pick<MenuModifierGroup, 'minSelect' | 'modifierIds' | 'defaultModifierIds'>,
): boolean {
  return (
    group.minSelect === 0 &&
    group.defaultModifierIds.length > 0 &&
    group.modifierIds.every((id) => group.defaultModifierIds.includes(id))
  );
}

/** The choices of a comes-with group that the cashier took off, in menu order. */
export const takenOff = (group: MenuModifierGroup, chosen: Chosen): string[] =>
  group.defaultModifierIds.filter((id) => !(chosen[group.id] ?? []).includes(id));

/** A forced group still short of its minimum. */
export const unanswered = (group: MenuModifierGroup, chosen: Chosen): boolean =>
  (chosen[group.id]?.length ?? 0) < group.minSelect;

function withoutNote(line: CartLine): Partial<CartLine> {
  const { note: _note, ...rest } = line;
  return rest;
}

/**
 * Split a line's modifiers into the groups' picks and the ones these tiles cannot show (a
 * removal, a half, a double, or a choice no group of the item offers): those are kept as they
 * are when the line is saved, never dropped without the cashier seeing them.
 */
function seedFrom(groups: readonly MenuModifierGroup[], initial: CartLine | undefined) {
  const chosen: Record<string, string[]> = Object.fromEntries(
    groups.map((g) => [g.id, [...g.defaultModifierIds]]),
  );
  const carried: CartModifier[] = [];
  if (initial === undefined) return { chosen, carried };
  const fromLine: Record<string, string[]> = {};
  for (const m of initial.modifiers) {
    // What the item comes with: a removal takes that choice off; an add of one is already on.
    const comesWith = groups.find((g) => isComesWith(g) && g.modifierIds.includes(m.modifierId));
    if (
      comesWith !== undefined &&
      m.portion === 'WHOLE' &&
      m.quantity === 1 &&
      (m.action === 'REMOVE' || m.action === 'ADD')
    ) {
      if (m.action === 'REMOVE')
        chosen[comesWith.id] = (chosen[comesWith.id] ?? []).filter((id) => id !== m.modifierId);
      continue;
    }
    const plain = m.action === 'ADD' && m.portion === 'WHOLE' && m.quantity === 1;
    const group = plain ? groups.find((g) => g.modifierIds.includes(m.modifierId)) : undefined;
    if (group === undefined) carried.push(m);
    else (fromLine[group.id] ??= []).push(m.modifierId);
  }
  return { chosen: { ...chosen, ...fromLine }, carried };
}

/**
 * The choices for one non-pizza item (size, wings style, sandwich cheese, side and dressing,
 * drink flavour), shared by the options sheet and the SP-1 options grid. Defaults start
 * chosen; a group's maximum is kept (one answer swaps, more stop at the limit). With
 * `initial` (a ticket line tapped for a change) everything starts as that line has it.
 */
export function useItemOptions(view: MenuView, item: MenuItem, opened?: CartLine) {
  // The line as it was when the tiles opened: a reload while they are open changes nothing here.
  const [initial] = useState(opened);
  const variants = useMemo(
    () => [...item.variants].sort((a, b) => a.sortOrder - b.sortOrder),
    [item],
  );
  const [variant, setVariant] = useState<MenuVariant>(() => {
    // Q-80: a new line starts on a size that is in stock when there is one.
    const first =
      variants.find((v) => v.id === initial?.variantId) ??
      variants.find((v) => v.available !== false) ??
      variants[0];
    if (first === undefined) throw new Error(`${item.name} has no sizes`);
    return first;
  });
  const groups = useMemo(() => view.groups(item), [view, item]);
  const [seed] = useState(() => seedFrom(groups, initial));
  const [chosen, setChosen] = useState<Chosen>(() => dropInapplicable(groups, seed.chosen));
  const [note, setNoteRaw] = useState(initial?.note ?? '');
  const setNote = (value: string) => {
    setNoteRaw(value.slice(0, MAX_NOTE_LENGTH));
  };

  /** The picks after a tap on one choice (pure: the panel looks ahead with it). */
  const toggled = (group: MenuModifierGroup, modifierId: string): Chosen => {
    const current = chosen[group.id] ?? [];
    let next: Chosen = chosen;
    if (current.includes(modifierId)) {
      // A forced one-of answer is changed by picking another, not by tapping it off.
      if (!(group.maxSelect === 1 && group.minSelect > 0))
        next = { ...chosen, [group.id]: current.filter((id) => id !== modifierId) };
    } else if (group.maxSelect === 1) next = { ...chosen, [group.id]: [modifierId] };
    else if (group.maxSelect === null || current.length < group.maxSelect)
      next = { ...chosen, [group.id]: [...current, modifierId] };
    return dropInapplicable(groups, next);
  };
  const toggle = (group: MenuModifierGroup, modifierId: string): Chosen => {
    const next = toggled(group, modifierId);
    setChosen(next);
    return next;
  };

  const activeOf = (picks: Chosen) => applicableGroups(groups, picks);
  const stepsOf = (picks: Chosen) => optionSteps(activeOf(picks), variants.length > 1);
  const active = activeOf(chosen);
  /** Forced groups (must pick at least one) still unanswered, in menu order. */
  const missing = active.filter((g) => unanswered(g, chosen));

  /** The modifiers a group offers in the chosen size, active ones only. */
  const choicesOf = (group: MenuModifierGroup) =>
    group.modifierIds
      .map((id) => view.modifier(id))
      .filter((m): m is NonNullable<typeof m> => m?.active === true)
      .filter((m) => m.sizeKeys === undefined || m.sizeKeys.includes(variant.sizeKey));

  /**
   * The line as chosen. A new one gets a new id; a changed one keeps its id and everything
   * these tiles do not show (combo slot, modifiers carried over).
   */
  const line = (quantity: number): CartLine => {
    const modifiers = active.flatMap((g): CartModifier[] =>
      isComesWith(g)
        ? // Only what was taken off goes on the line; the hub applies the rest on its own.
          takenOff(g, chosen).map((modifierId) => ({
            modifierId,
            action: 'REMOVE' as const,
            portion: 'WHOLE' as const,
            quantity: 1,
          }))
        : (chosen[g.id] ?? [])
            // Defaults the hub applies on its own are not sent, so the ticket stays tidy.
            .filter(
              (id) =>
                !(
                  g.defaultModifierIds.includes(id) &&
                  (chosen[g.id]?.length ?? 0) === g.defaultModifierIds.length &&
                  g.defaultModifierIds.every((d) => chosen[g.id]?.includes(d))
                ),
            )
            .map((modifierId) => ({
              modifierId,
              action: 'ADD' as const,
              portion: 'WHOLE' as const,
              quantity: 1,
            })),
    );
    const kept: Partial<CartLine> =
      initial === undefined ? { lineId: newLineId() } : withoutNote(initial);
    const typed = note.trim();
    return {
      ...kept,
      itemId: item.id,
      variantId: variant.id,
      quantity,
      modifiers: [...modifiers, ...seed.carried],
      ...(typed === '' ? {} : { note: typed }),
    };
  };

  return {
    variants,
    variant,
    setVariant,
    groups,
    active,
    chosen,
    toggle,
    stepsOf,
    missing,
    choicesOf,
    note,
    setNote,
    line,
  };
}
