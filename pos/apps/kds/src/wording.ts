import type {
  FulfillmentType,
  KitchenAction,
  KitchenTicket,
  ModifierAction,
  Portion,
} from '@cassidys/contracts';

/*
 * Every code the hub sends that a cook can see, in plain words, in one place.
 * test/wording.test.ts walks the contract's own lists and fails when a new value has no
 * wording here. Where the kitchen printer has a word for the same thing (packages/printing
 * kitchen.ts: LEFT, RIGHT, THIRD 1, QUARTER 1, ADD, REMOVE, DINE-IN) the screen uses it.
 */

export const FULFILLMENT_WORDS: Readonly<Record<FulfillmentType, string>> = {
  PICKUP: 'Pickup',
  DELIVERY: 'Delivery',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};

/** Which part of the pizza. A whole pizza has no prefix: the topping name stands alone. */
export const PORTION_WORDS: Readonly<Record<Portion, string>> = {
  WHOLE: '',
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

export const TICKET_STATUS_WORDS: Readonly<Record<KitchenTicket['status'], string>> = {
  QUEUED: 'Not started',
  IN_PROGRESS: 'In progress',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
};

/** A first ticket says nothing extra. */
export const TICKET_KIND_WORDS: Readonly<Record<KitchenTicket['kind'], string>> = {
  ORIGINAL: '',
  MODIFIED: 'Changed',
  CANCELLED: 'Cancelled',
};

/** What happened to a line on a changed order, as the printer's ADD / REMOVE. */
export const CHANGE_WORDS: Readonly<Record<KitchenTicket['changes'][number]['action'], string>> = {
  ADD: 'Add',
  CHANGE: 'Change',
  REMOVE: 'Remove',
};

/** The cook's own buttons, used when a held action is named on screen. */
export const ACTION_WORDS: Readonly<Record<KitchenAction['action'], string>> = {
  START: 'Start',
  BUMP: 'Bump',
  RECALL: 'Recall',
};

/**
 * The modifier action only changes how a line is drawn (a removal is highlighted); the hub's
 * label already carries NO / XTRA / SUB, as on the printed ticket. Listed so a new value is
 * decided on purpose.
 */
export const MODIFIER_ACTION_DRAWN_AS_REMOVAL: Readonly<Record<ModifierAction, boolean>> = {
  ADD: false,
  REMOVE: true,
  LIGHT: false,
  EXTRA: false,
  DOUBLE: false,
  SUBSTITUTE: false,
  ON_SIDE: false,
};

/** "Left half: Pepperoni" for part of a pizza, "Pepperoni" for the whole of it. */
export function modifierText(portion: Portion, label: string): string {
  const where = PORTION_WORDS[portion];
  return where === '' ? label : `${where}: ${label}`;
}

/**
 * A ticket's age as a cook reads it from across the kitchen: minutes up to two hours, then
 * hours, then days. "5530 min" on a ticket left from another day says nothing at a glance.
 */
export function ageText(minutes: number): string {
  const whole = Math.max(0, Math.floor(minutes));
  if (whole < 120) return `${String(whole)} min`;
  const hours = Math.floor(whole / 60);
  if (hours < 48) return `${String(hours)} h ${String(whole % 60)} min`;
  return `${String(Math.floor(hours / 24))} days`;
}
