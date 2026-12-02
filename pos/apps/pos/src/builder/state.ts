import {
  SECTION_PORTIONS,
  type CartLine,
  type CartModifier,
  type ModifierAction,
  type Portion,
  type SectionStyle,
} from '@cassidys/contracts';
import {
  allowedModifierIds,
  hasSize,
  itemName,
  itemOf,
  modifierName,
  offeredInSize,
  recipeOf,
  sectionOwnGroupsFor,
  sizeSoldOut,
  toppingGroupsFor,
  variantFor,
  wholeGroupsFor,
  type MenuView,
} from './menu-view';

/**
 * The builder's state and its pure transitions. The screen dispatches, the
 * reducer decides, `toCartLine` emits what the hub prices. Nothing here knows
 * a price (ADR-0004): the owner's split rules (ADR-0011) only shape the line.
 *
 * Shape: the pizza is either whole (`style === null`, identity `wholeItemId`)
 * or split into `parts`, one per portion of `style`, each a pizza of the same
 * size with its own toppings. `wholeToppings` always sit on the line itself:
 * whole-pizza toppings when split, every topping (whole or on a half) when not.
 * `options` are the crust/sauce/cheese choices, keyed by group.
 */

export interface ToppingSelection {
  readonly action: ModifierAction;
  readonly portion: Portion;
}

export interface SectionState {
  readonly itemId: string;
  /** modifierId → action; the portion is the section's own. */
  readonly toppings: ReadonlyMap<string, ModifierAction>;
}

export interface BuilderState {
  readonly sizeKey: string;
  /** The pizza when whole: the item tapped, or whatever a section picker chose. */
  readonly wholeItemId: string;
  /** Whole-pizza option groups: groupId → chosen modifier ids. */
  readonly options: ReadonlyMap<string, readonly string[]>;
  readonly wholeToppings: ReadonlyMap<string, ToppingSelection>;
  readonly style: SectionStyle | null;
  readonly parts: ReadonlyMap<Portion, SectionState>;
  /** Which pizza the topping matrix edits: the whole, or one section. */
  readonly scope: Portion;
  readonly quantity: number;
  readonly note: string;
  /** Inline notes from the last change ("Strawberries is not offered on Small; removed"). */
  readonly notices: readonly string[];
}

export type BuilderAction =
  | { type: 'size'; sizeKey: string }
  | { type: 'style'; style: SectionStyle | null }
  | { type: 'scope'; scope: Portion }
  | { type: 'pizza'; itemId: string }
  /** A tap on a pizza tile: picks that pizza, or takes it off again when it is the one chosen. */
  | { type: 'tapPizza'; itemId: string }
  | { type: 'tap'; modifierId: string }
  | { type: 'set'; modifierId: string; action: ModifierAction | null; portion?: Portion }
  | { type: 'option'; groupId: string; modifierId: string }
  | { type: 'quantity'; quantity: number }
  | { type: 'note'; note: string }
  | { type: 'dismissNotices' };

export const MAX_QUANTITY = 99;
export const MAX_NOTE_LENGTH = 200;

const NO_TOPPINGS: ReadonlyMap<string, ModifierAction> = new Map();

// ---- initial state ------------------------------------------------------------

export function initialState(view: MenuView, initial: CartLine | undefined): BuilderState {
  if (initial === undefined) {
    const wholeItemId = view.tappedItemId;
    const sizeKey = defaultSizeKey(view, wholeItemId);
    return {
      sizeKey,
      wholeItemId,
      options: defaultOptions(view, wholeItemId, sizeKey, new Map()),
      wholeToppings: new Map(),
      style: null,
      parts: new Map(),
      scope: 'WHOLE',
      quantity: 1,
      note: '',
      notices: [],
    };
  }

  const lineItem = view.itemsById.get(initial.itemId) ?? view.baseItem;
  const sizeKey =
    lineItem.variants.find((v) => v.id === initial.variantId)?.sizeKey ??
    defaultSizeKey(view, lineItem.id);
  const wholeGroupIds = new Set(wholeGroupsFor(view, lineItem.id).map((g) => g.id));
  const chosen = new Map<string, string[]>();
  const removedDefaults = new Set<string>();
  const wholeToppings = new Map<string, ToppingSelection>();
  for (const m of initial.modifiers) {
    const group = groupOf(view, lineItem.id, m.modifierId);
    if (group !== undefined && wholeGroupIds.has(group.id)) {
      if (m.action === 'REMOVE') removedDefaults.add(m.modifierId);
      else chosen.set(group.id, [...(chosen.get(group.id) ?? []), m.modifierId]);
    } else {
      wholeToppings.set(m.modifierId, { action: m.action, portion: m.portion });
    }
  }
  const options = defaultOptions(view, lineItem.id, sizeKey, chosen, removedDefaults);

  if (initial.sections === undefined) {
    return {
      sizeKey,
      wholeItemId: lineItem.id,
      options,
      wholeToppings,
      style: null,
      parts: new Map(),
      scope: 'WHOLE',
      quantity: initial.quantity,
      note: initial.note ?? '',
      notices: [],
    };
  }

  const parts = new Map<Portion, SectionState>();
  for (const part of initial.sections.parts) {
    parts.set(part.portion, {
      itemId: part.itemId,
      toppings: new Map(part.modifiers.map((m) => [m.modifierId, m.action])),
    });
  }
  const style = initial.sections.style;
  for (const portion of SECTION_PORTIONS[style]) {
    if (!parts.has(portion))
      parts.set(portion, { itemId: view.baseItem.id, toppings: NO_TOPPINGS });
  }
  return {
    sizeKey,
    wholeItemId: view.baseItem.id,
    options,
    wholeToppings,
    style,
    parts,
    scope: SECTION_PORTIONS[style][0] ?? 'WHOLE',
    quantity: initial.quantity,
    note: initial.note ?? '',
    notices: [],
  };
}

function defaultSizeKey(view: MenuView, itemId: string): string {
  const item = itemOf(view, itemId);
  const all = [...item.variants].sort((a, b) => a.sortOrder - b.sortOrder);
  // Q-80: start on a size that is in stock when there is one.
  const inStock = all.filter((v) => v.available !== false);
  const sorted = inStock.length > 0 ? inStock : all;
  const preferred = sorted.find((v) => v.sizeKey === 'large') ?? sorted[0];
  return preferred?.sizeKey ?? view.sizes[0]?.sizeKey ?? '';
}

/**
 * Whole-pizza groups start on their defaults (filtered to the size); `chosen`
 * overrides a group entirely; a removed default leaves its group empty.
 */
function defaultOptions(
  view: MenuView,
  itemId: string,
  sizeKey: string,
  chosen: ReadonlyMap<string, readonly string[]>,
  removedDefaults: ReadonlySet<string> = new Set(),
): Map<string, readonly string[]> {
  const options = new Map<string, readonly string[]>();
  for (const group of wholeGroupsFor(view, itemId)) {
    const picked = chosen.get(group.id);
    if (picked !== undefined) {
      options.set(group.id, picked);
      continue;
    }
    const defaults = group.defaultModifierIds.filter((id) => {
      const modifier = view.modifiersById.get(id);
      return modifier !== undefined && offeredInSize(modifier, sizeKey) && !removedDefaults.has(id);
    });
    options.set(group.id, defaults);
  }
  return options;
}

function groupOf(view: MenuView, itemId: string, modifierId: string) {
  return itemOf(view, itemId)
    .modifierGroupIds.map((id) => view.groupsById.get(id))
    .find((g) => g?.modifierIds.includes(modifierId) === true);
}

// ---- transitions --------------------------------------------------------------

export function reduce(view: MenuView, state: BuilderState, action: BuilderAction): BuilderState {
  switch (action.type) {
    case 'size':
      return changeSize(view, state, action.sizeKey);
    case 'style':
      return changeStyle(view, state, action.style);
    case 'scope':
      return { ...state, scope: action.scope, notices: [] };
    case 'pizza':
      return choosePizza(view, state, action.itemId);
    case 'tapPizza':
      return tapPizza(view, state, action.itemId);
    case 'tap':
      return tapTopping(view, state, action.modifierId);
    case 'set':
      return setTopping(view, state, action.modifierId, action.action, action.portion);
    case 'option':
      return toggleOption(view, state, action.groupId, action.modifierId);
    case 'quantity':
      return { ...state, quantity: clampQuantity(action.quantity), notices: [] };
    case 'note':
      return { ...state, note: action.note.slice(0, MAX_NOTE_LENGTH), notices: [] };
    case 'dismissNotices':
      return { ...state, notices: [] };
  }
}

export function clampQuantity(quantity: number): number {
  if (!Number.isFinite(quantity)) return 1;
  return Math.min(MAX_QUANTITY, Math.max(1, Math.trunc(quantity)));
}

/** The item whose recipe and groups the active scope shows. */
export function scopeItemId(view: MenuView, state: BuilderState): string {
  if (state.scope === 'WHOLE') return state.style === null ? state.wholeItemId : view.baseItem.id;
  return state.parts.get(state.scope)?.itemId ?? view.baseItem.id;
}

/** The item the line is priced as: the base pizza when split, else the whole pizza. */
export function lineItemId(view: MenuView, state: BuilderState): string {
  return state.style === null ? state.wholeItemId : view.baseItem.id;
}

/**
 * Toppings of the active scope as modifierId → selection (section toppings are WHOLE within it).
 * A section also shows what the whole pizza carries, since that is on it too (owner, note 1 of
 * 2026-11-25: pepperoni put on before the split was on both halves, yet the left half listed
 * nothing to take off). A topping the section's own pizza already includes reads as included.
 */
export function scopeToppings(
  view: MenuView,
  state: BuilderState,
): ReadonlyMap<string, ToppingSelection> {
  if (state.scope === 'WHOLE') return state.wholeToppings;
  const part = state.parts.get(state.scope);
  if (part === undefined) return new Map();
  const recipe = recipeOf(view, part.itemId);
  const shown = new Map<string, ToppingSelection>();
  for (const [id, sel] of state.wholeToppings) {
    if (!recipe.has(id)) shown.set(id, { action: sel.action, portion: 'WHOLE' });
  }
  for (const [id, action] of part.toppings) shown.set(id, { action, portion: 'WHOLE' });
  return shown;
}

function changeSize(view: MenuView, state: BuilderState, sizeKey: string): BuilderState {
  if (sizeKey === state.sizeKey) return state;
  const notices: string[] = [];
  let wholeItemId = state.wholeItemId;
  if (state.style === null && !hasSize(itemOf(view, wholeItemId), sizeKey)) {
    notices.push(`${itemName(view, wholeItemId)} does not come in ${sizeName(view, sizeKey)}.`);
    wholeItemId = view.baseItem.id;
  }

  const wholeToppings = new Map<string, ToppingSelection>();
  for (const [id, sel] of state.wholeToppings) {
    if (keepInSize(view, id, sizeKey, notices)) wholeToppings.set(id, sel);
  }

  const parts = new Map<Portion, SectionState>();
  for (const [portion, part] of state.parts) {
    let itemId = part.itemId;
    if (!hasSize(itemOf(view, itemId), sizeKey)) {
      notices.push(
        `${itemName(view, itemId)} does not come in ${sizeName(view, sizeKey)}; ${portionLabel(portion)} is now ${itemName(view, view.baseItem.id)}.`,
      );
      itemId = view.baseItem.id;
    }
    // A half that became another pizza drops the old pizza's own answers (its bacon).
    const allowed = allowedModifierIds(view, itemId);
    const toppings = new Map<string, ModifierAction>();
    for (const [id, action] of part.toppings) {
      if (allowed.has(id) && keepInSize(view, id, sizeKey, notices)) toppings.set(id, action);
    }
    parts.set(portion, { itemId, toppings });
  }

  const options = new Map<string, readonly string[]>();
  for (const group of wholeGroupsFor(view, lineItemId(view, { ...state, wholeItemId }))) {
    const current = state.options.get(group.id) ?? [];
    const kept = current.filter((id) => keepInSize(view, id, sizeKey, notices));
    options.set(group.id, kept);
  }

  let next: BuilderState = {
    ...state,
    sizeKey,
    wholeItemId,
    wholeToppings,
    parts,
    options,
    notices,
  };
  const variant = variantFor(itemOf(view, lineItemId(view, next)), sizeKey);
  if (next.style !== null && variant !== undefined && !variant.allowsSections) {
    next = changeStyle(view, next, null);
    next = {
      ...next,
      notices: [...notices, `${variant.name} pizzas are sold whole; the split was removed.`],
    };
  }
  return next;
}

function keepInSize(view: MenuView, modifierId: string, sizeKey: string, notices: string[]) {
  const modifier = view.modifiersById.get(modifierId);
  if (modifier === undefined || offeredInSize(modifier, sizeKey)) return true;
  notices.push(`${modifier.name} is not offered on ${sizeName(view, sizeKey)}; removed.`);
  return false;
}

function sizeName(view: MenuView, sizeKey: string): string {
  return view.sizes.find((s) => s.sizeKey === sizeKey)?.name ?? sizeKey;
}

/**
 * Whole → split: every section starts as the current pizza (its identity and
 * its recipe changes); whole ADD toppings stay on the whole; a half topping
 * moves into its half when splitting in halves, otherwise it is dropped with a
 * note. Split → split: sections keep their index; new ones copy the first.
 * Split → whole: the first section becomes the pizza, the rest are dropped.
 */
function changeStyle(
  view: MenuView,
  state: BuilderState,
  style: SectionStyle | null,
): BuilderState {
  if (style === state.style) return state;
  const notices: string[] = [];

  if (style === null) {
    const first = firstPart(state);
    const wholeItemId = first?.itemId ?? view.baseItem.id;
    const wholeToppings = new Map(state.wholeToppings);
    // The section pizza's own answers (Pesto Chicken's bacon) become its whole-pizza options.
    // Any older answer (from before the split) goes: only the first section's answers stand.
    const ownGroups = sectionOwnGroupsFor(view, wholeItemId);
    const lineGroups = new Set(wholeGroupsFor(view, view.baseItem.id).map((g) => g.id));
    const options = new Map([...state.options].filter(([groupId]) => lineGroups.has(groupId)));
    for (const group of ownGroups) {
      options.set(
        group.id,
        [...(first?.toppings.keys() ?? [])].filter((id) => group.modifierIds.includes(id)),
      );
    }
    if (first !== undefined) {
      for (const [id, action] of first.toppings) {
        if (ownGroups.some((g) => g.modifierIds.includes(id))) continue;
        if (!wholeToppings.has(id)) wholeToppings.set(id, { action, portion: 'WHOLE' });
      }
    }
    const dropped = [...state.parts.values()].filter((p) => !samePart(p, first)).length;
    if (dropped > 0)
      notices.push(`${dropped} other ${dropped === 1 ? 'section was' : 'sections were'} dropped.`);
    return {
      ...state,
      style: null,
      parts: new Map(),
      wholeItemId,
      wholeToppings,
      options,
      scope: 'WHOLE',
      notices,
    };
  }

  const portions = SECTION_PORTIONS[style];
  const parts = new Map<Portion, SectionState>();
  let wholeToppings = state.wholeToppings;
  let wholeItemId = state.wholeItemId;

  if (state.style === null) {
    const recipe = recipeOf(view, state.wholeItemId);
    const sectionToppings = new Map<string, ModifierAction>();
    const kept = new Map<string, ToppingSelection>();
    const halves = new Map<Portion, Map<string, ModifierAction>>();
    // The pizza's own answers (Pesto Chicken's bacon) go with it into every section.
    for (const id of ownAnswers(view, state.wholeItemId, (g) => state.options.get(g) ?? []))
      sectionToppings.set(id, 'ADD');
    for (const [id, sel] of state.wholeToppings) {
      if (recipe.has(id)) sectionToppings.set(id, sel.action);
      else if (sel.portion === 'WHOLE') kept.set(id, sel);
      else if (style === 'HALVES' && portions.includes(sel.portion)) {
        const half = halves.get(sel.portion) ?? new Map<string, ModifierAction>();
        half.set(id, sel.action);
        halves.set(sel.portion, half);
      } else {
        notices.push(
          `${modifierName(view, id)} on the ${portionLabel(sel.portion).toLowerCase()} was dropped; add it to a section.`,
        );
      }
    }
    for (const portion of portions) {
      const toppings = new Map(sectionToppings);
      for (const [id, action] of halves.get(portion) ?? []) toppings.set(id, action);
      parts.set(portion, { itemId: state.wholeItemId, toppings });
    }
    wholeToppings = kept;
    wholeItemId = view.baseItem.id;
  } else {
    const old = SECTION_PORTIONS[state.style]
      .map((p) => state.parts.get(p))
      .filter((p): p is SectionState => p !== undefined);
    const first = old[0] ?? { itemId: view.baseItem.id, toppings: NO_TOPPINGS };
    portions.forEach((portion, i) => {
      parts.set(portion, old[i] ?? first);
    });
    const dropped = old.length - portions.length;
    if (dropped > 0)
      notices.push(`${dropped} ${dropped === 1 ? 'section was' : 'sections were'} dropped.`);
  }

  return {
    ...state,
    style,
    parts,
    wholeToppings,
    wholeItemId,
    scope: portions[0] ?? 'WHOLE',
    notices,
  };
}

function firstPart(state: BuilderState): SectionState | undefined {
  if (state.style === null) return undefined;
  for (const portion of SECTION_PORTIONS[state.style]) {
    const part = state.parts.get(portion);
    if (part !== undefined) return part;
  }
  return undefined;
}

function samePart(a: SectionState, b: SectionState | undefined): boolean {
  if (a.itemId !== b?.itemId || a.toppings.size !== b.toppings.size) return false;
  for (const [id, action] of a.toppings) if (b.toppings.get(id) !== action) return false;
  return true;
}

/** Pick the pizza for the active scope; ADD toppings outside the new recipe survive, nothing else. */
function choosePizza(view: MenuView, state: BuilderState, itemId: string): BuilderState {
  if (!view.itemsById.has(itemId)) return state;
  const recipe = recipeOf(view, itemId);
  if (state.scope === 'WHOLE') {
    if (state.style !== null) return state;
    const wholeToppings = new Map<string, ToppingSelection>();
    for (const [id, sel] of state.wholeToppings) {
      if (sel.action === 'ADD' && !recipe.has(id)) wholeToppings.set(id, sel);
    }
    const chosen = new Map<string, readonly string[]>();
    for (const group of wholeGroupsFor(view, itemId)) {
      const current = state.options.get(group.id);
      if (current !== undefined) chosen.set(group.id, current);
    }
    return {
      ...state,
      wholeItemId: itemId,
      wholeToppings,
      options: defaultOptions(view, itemId, state.sizeKey, chosen),
      notices: [],
    };
  }
  const part = state.parts.get(state.scope);
  if (part === undefined) return state;
  // An answer to the old pizza's own choice (Pesto Chicken's bacon) goes with that pizza.
  const allowed = allowedModifierIds(view, itemId);
  const toppings = new Map<string, ModifierAction>();
  for (const [id, action] of part.toppings) {
    if (action === 'ADD' && !recipe.has(id) && allowed.has(id)) toppings.set(id, action);
  }
  const parts = new Map(state.parts);
  parts.set(state.scope, { itemId, toppings });
  return { ...state, parts, notices: [] };
}

/**
 * A tap on a pizza tile. Any pizza but the one the active scope already is gets picked. The
 * one it is comes off again (owner, 2026-11-23: "it didn't let me de select the combo on one
 * half"): the scope goes back to the plain pizza through `choosePizza`, so taking a specialty
 * off and tapping the Cheese Pizza tile are one transition, on a section and on a whole pizza
 * alike. The plain pizza's own tile has nothing to take off: it picks the plain pizza, as before.
 */
function tapPizza(view: MenuView, state: BuilderState, itemId: string): BuilderState {
  const plain = view.baseItem;
  if (itemId !== scopeItemId(view, state) || itemId === plain.id)
    return choosePizza(view, state, itemId);
  // Q-80: the plain pizza is sold out in this size, so its own tile cannot be chosen either:
  // there is nothing to go back to, and a note says why the specialty stayed.
  if (sizeSoldOut(plain, state.sizeKey))
    return {
      ...state,
      notices: [`${plain.name} is sold out in ${sizeName(view, state.sizeKey)}.`],
    };
  return choosePizza(view, state, plain.id);
}

/**
 * BLUEPRINT §13.4 tap cycling. Whole pizza, not split, halves allowed:
 * off → WHOLE → LEFT → RIGHT → off. Split, or no halves: off → WHOLE → off.
 * Inside a section: off → on → off. An included recipe topping toggles
 * removed ("no olives"). Any other action (extra, light…) taps back to plain.
 */
function tapTopping(view: MenuView, state: BuilderState, modifierId: string): BuilderState {
  const included = recipeOf(view, scopeItemId(view, state)).has(modifierId);
  const current = scopeToppings(view, state).get(modifierId);
  let next: ToppingSelection | null;
  if (included) {
    next = current === undefined ? { action: 'REMOVE', portion: 'WHOLE' } : null;
  } else if (current === undefined) {
    next = { action: 'ADD', portion: 'WHOLE' };
  } else if (current.action !== 'ADD') {
    next = null;
  } else if (state.scope !== 'WHOLE' || state.style !== null || !view.halvesAllowed) {
    next = null;
  } else if (current.portion === 'WHOLE') {
    next = { action: 'ADD', portion: 'LEFT' };
  } else if (current.portion === 'LEFT') {
    next = { action: 'ADD', portion: 'RIGHT' };
  } else {
    next = null;
  }
  return writeTopping(view, state, modifierId, next);
}

/** Long-press sheet: set an action (and, on the whole pizza, a portion) or clear. */
function setTopping(
  view: MenuView,
  state: BuilderState,
  modifierId: string,
  action: ModifierAction | null,
  portion: Portion | undefined,
): BuilderState {
  if (action === null) return writeTopping(view, state, modifierId, null);
  const modifier = view.modifiersById.get(modifierId);
  if (modifier === undefined) return state;
  if ((action === 'EXTRA' || action === 'DOUBLE') && !modifier.allowsExtra) return state;
  const included = recipeOf(view, scopeItemId(view, state)).has(modifierId);
  if (action === 'REMOVE' && !included) return writeTopping(view, state, modifierId, null);
  const current = scopeToppings(view, state).get(modifierId);
  const partialOk =
    state.scope === 'WHOLE' &&
    state.style === null &&
    view.halvesAllowed &&
    modifier.allowsPortions;
  const wanted = portion ?? current?.portion ?? 'WHOLE';
  const finalPortion = partialOk && action !== 'REMOVE' ? wanted : 'WHOLE';
  return writeTopping(view, state, modifierId, { action, portion: finalPortion });
}

/**
 * Set or clear a topping in the active scope. On a split pizza a topping is on the whole
 * pizza or in sections, never both (the hub refuses that: it would be charged twice). Choosing
 * it on the whole moves it off the sections; changing it on one section moves it off the whole
 * onto the other sections, so only that section changes. A note says so.
 */
function writeTopping(
  view: MenuView,
  state: BuilderState,
  modifierId: string,
  next: ToppingSelection | null,
): BuilderState {
  const name = modifierName(view, modifierId);
  if (state.scope === 'WHOLE') {
    const wholeToppings = new Map(state.wholeToppings);
    if (next === null) wholeToppings.delete(modifierId);
    else wholeToppings.set(modifierId, next);
    const from =
      next === null || state.style === null
        ? []
        : SECTION_PORTIONS[state.style].filter(
            (p) => state.parts.get(p)?.toppings.has(modifierId) === true,
          );
    if (from.length === 0) return { ...state, wholeToppings, notices: [] };
    const parts = new Map(state.parts);
    for (const portion of from) {
      const part = parts.get(portion);
      if (part === undefined) continue;
      const toppings = new Map(part.toppings);
      toppings.delete(modifierId);
      parts.set(portion, { ...part, toppings });
    }
    const where = from.map((p) => portionLabel(p).toLowerCase()).join(' and ');
    return {
      ...state,
      wholeToppings,
      parts,
      notices: [`${name} was on the ${where}; moved to the whole pizza.`],
    };
  }
  const part = state.parts.get(state.scope);
  if (part === undefined) return state;
  const toppings = new Map(part.toppings);
  if (next === null) toppings.delete(modifierId);
  else toppings.set(modifierId, next.action);
  const parts = new Map(state.parts);
  parts.set(state.scope, { ...part, toppings });
  const onWhole = state.wholeToppings.get(modifierId);
  if (onWhole === undefined || state.style === null) return { ...state, parts, notices: [] };
  // A change on one section changes that section only (owner, note 1 of 2026-11-25): the
  // whole pizza's topping comes off the whole and stays, as it was, on every other section.
  const wholeToppings = new Map(state.wholeToppings);
  wholeToppings.delete(modifierId);
  const others = SECTION_PORTIONS[state.style].filter((p) => p !== state.scope);
  for (const portion of others) {
    const other = parts.get(portion);
    if (other === undefined || other.toppings.has(modifierId)) continue;
    parts.set(portion, {
      ...other,
      toppings: new Map([...other.toppings, [modifierId, onWhole.action]]),
    });
  }
  const here = portionLabel(state.scope).toLowerCase();
  const where = others.map((p) => portionLabel(p).toLowerCase()).join(' and ');
  return {
    ...state,
    parts,
    wholeToppings,
    notices: [`Only the ${here} changed; ${name} stays on the ${where}.`],
  };
}

/** Crust/sauce/cheese tiles: single-select replaces, multi-select toggles, minSelect holds the last one. */
function toggleOption(view: MenuView, state: BuilderState, groupId: string, modifierId: string) {
  const group = view.groupsById.get(groupId);
  if (group?.modifierIds.includes(modifierId) !== true) return state;
  // On a section, a group of that section's own pizza (Pesto Chicken's bacon) is answered
  // there; its answer sits with the section's toppings and is sent in that section.
  const part = state.scope === 'WHOLE' ? undefined : state.parts.get(state.scope);
  const onSection =
    part !== undefined && sectionOwnGroupsFor(view, part.itemId).some((g) => g.id === groupId);
  const current = onSection
    ? [...part.toppings.keys()].filter((id) => group.modifierIds.includes(id))
    : (state.options.get(groupId) ?? []);
  let next: readonly string[];
  if (current.includes(modifierId)) {
    if (current.length - 1 < group.minSelect) return state;
    next = current.filter((id) => id !== modifierId);
  } else if (group.maxSelect === 1) {
    next = [modifierId];
  } else if (group.maxSelect !== null && current.length >= group.maxSelect) {
    return state;
  } else {
    next = [...current, modifierId];
  }
  if (onSection) {
    const toppings = new Map([...part.toppings].filter(([id]) => !group.modifierIds.includes(id)));
    for (const id of next) toppings.set(id, 'ADD');
    const parts = new Map(state.parts);
    parts.set(state.scope, { ...part, toppings });
    return { ...state, parts, notices: [] };
  }
  const options = new Map(state.options);
  options.set(groupId, next);
  return { ...state, options, notices: [] };
}

/** The answers to an item's own groups, as chosen ids (whole-pizza options of that item). */
function ownAnswers(
  view: MenuView,
  itemId: string,
  chosen: (groupId: string) => readonly string[],
): string[] {
  return sectionOwnGroupsFor(view, itemId).flatMap((g) => chosen(g.id));
}

// ---- output -------------------------------------------------------------------

function modifier(modifierId: string, action: ModifierAction, portion: Portion): CartModifier {
  return { modifierId, action, portion, quantity: 1 };
}

/**
 * The line the hub prices and the cart stores (CartLineSchema). Options equal
 * to a group's defaults are left out (the engine applies defaults itself, and
 * the ticket stays quiet); a deselected default in an optional group is sent
 * as REMOVE so the engine does not put it back.
 */
export function toCartLine(view: MenuView, state: BuilderState, lineId?: string): CartLine {
  const itemId = lineItemId(view, state);
  const item = itemOf(view, itemId);
  const variant = variantFor(item, state.sizeKey) ?? item.variants[0];
  const allowed = allowedModifierIds(view, itemId);
  const modifiers: CartModifier[] = [];

  for (const group of wholeGroupsFor(view, itemId)) {
    const chosen = (state.options.get(group.id) ?? []).filter((id) => allowed.has(id));
    const defaults = group.defaultModifierIds;
    const isDefault =
      chosen.length === defaults.length && chosen.every((id) => defaults.includes(id));
    if (isDefault) continue;
    if (chosen.length === 0) {
      for (const id of defaults) modifiers.push(modifier(id, 'REMOVE', 'WHOLE'));
      continue;
    }
    for (const id of chosen) modifiers.push(modifier(id, 'ADD', 'WHOLE'));
  }
  const toppingGroups = new Set(toppingGroupsFor(view, itemId).flatMap((g) => g.modifierIds));
  for (const [id, sel] of state.wholeToppings) {
    if (toppingGroups.has(id)) modifiers.push(modifier(id, sel.action, sel.portion));
  }

  const line: CartLine = {
    itemId,
    variantId: variant?.id ?? state.sizeKey,
    quantity: state.quantity,
    modifiers,
  };
  if (lineId !== undefined) line.lineId = lineId;
  if (state.style !== null) {
    line.sections = {
      style: state.style,
      parts: sectionPortions(state.style).map((portion) => {
        const part = state.parts.get(portion) ?? {
          itemId: view.baseItem.id,
          toppings: NO_TOPPINGS,
        };
        return {
          portion,
          itemId: part.itemId,
          modifiers: [...part.toppings].map(([id, action]) => modifier(id, action, 'WHOLE')),
        };
      }),
    };
  }
  const note = state.note.trim();
  if (note !== '') line.note = note;
  return line;
}

/** The portions of a style, typed without WHOLE (CartSectionSchema excludes it). */
export function sectionPortions(style: SectionStyle): readonly Exclude<Portion, 'WHOLE'>[] {
  return SECTION_PORTIONS[style].filter((p): p is Exclude<Portion, 'WHOLE'> => p !== 'WHOLE');
}

// ---- labels -------------------------------------------------------------------

const PORTION_LABELS: Readonly<Record<Portion, string>> = {
  WHOLE: 'Whole',
  LEFT: 'Left half',
  RIGHT: 'Right half',
  T1: 'Third 1',
  T2: 'Third 2',
  T3: 'Third 3',
  Q1: 'Quarter 1',
  Q2: 'Quarter 2',
  Q3: 'Quarter 3',
  Q4: 'Quarter 4',
};

export function portionLabel(portion: Portion): string {
  return PORTION_LABELS[portion];
}

export const STYLE_LABELS: Readonly<Record<SectionStyle, string>> = {
  HALVES: 'Halves',
  THIRDS: 'Thirds',
  QUARTERS: 'Quarters',
};

export const ACTION_LABELS: Readonly<Record<ModifierAction, string>> = {
  ADD: 'Regular',
  REMOVE: 'No',
  LIGHT: 'Light',
  EXTRA: 'Extra',
  DOUBLE: 'Double',
  SUBSTITUTE: 'Sub',
  ON_SIDE: 'On the side',
};
