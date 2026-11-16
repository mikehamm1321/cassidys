import { describe, expect, it } from 'vitest';
import {
  FulfillmentTypeSchema,
  KitchenActionSchema,
  KitchenTicketSchema,
  ModifierActionSchema,
  PortionSchema,
} from '@cassidys/contracts';
import {
  ACTION_WORDS,
  ageText,
  CHANGE_WORDS,
  FULFILLMENT_WORDS,
  MODIFIER_ACTION_DRAWN_AS_REMOVAL,
  modifierText,
  PORTION_WORDS,
  TICKET_KIND_WORDS,
  TICKET_STATUS_WORDS,
} from '../src/wording';

// Each table must have an entry for every value the hub can send; a new value fails here
// until someone gives it words.
const tables: [string, readonly string[], Record<string, unknown>][] = [
  ['fulfillment type', FulfillmentTypeSchema.options, FULFILLMENT_WORDS],
  ['portion', PortionSchema.options, PORTION_WORDS],
  ['ticket status', KitchenTicketSchema.shape.status.options, TICKET_STATUS_WORDS],
  ['ticket kind', KitchenTicketSchema.shape.kind.options, TICKET_KIND_WORDS],
  ['change action', KitchenTicketSchema.shape.changes.element.shape.action.options, CHANGE_WORDS],
  ['kitchen action', KitchenActionSchema.shape.action.options, ACTION_WORDS],
  ['modifier action', ModifierActionSchema.options, MODIFIER_ACTION_DRAWN_AS_REMOVAL],
];

for (const [name, values, table] of tables) {
  it(`has wording for every ${name}, and nothing extra`, () => {
    expect(Object.keys(table).sort()).toEqual([...values].sort());
  });
}

it('never shows a raw code as its own wording', () => {
  for (const table of [
    FULFILLMENT_WORDS,
    PORTION_WORDS,
    TICKET_STATUS_WORDS,
    TICKET_KIND_WORDS,
    CHANGE_WORDS,
    ACTION_WORDS,
  ] as Record<string, string>[])
    for (const [code, words] of Object.entries(table)) {
      expect(words).not.toBe(code);
      expect(words).not.toContain('_');
    }
});

it('names a whole pizza topping alone and a half with its side', () => {
  expect(modifierText('WHOLE', 'Pepperoni')).toBe('Pepperoni');
  expect(modifierText('LEFT', 'Pepperoni')).toBe('Left half: Pepperoni');
  expect(modifierText('RIGHT', 'NO ONION')).toBe('Right half: NO ONION');
  expect(modifierText('T2', 'Ham')).toBe('Third 2: Ham');
  expect(modifierText('Q4', 'Ham')).toBe('Quarter 4: Ham');
});

describe('ticket age', () => {
  it.each([
    [0, '0 min'],
    [21, '21 min'],
    [119, '119 min'],
    [120, '2 h 0 min'],
    [185, '3 h 5 min'],
    [2879, '47 h 59 min'],
    [2880, '2 days'],
    [5530, '3 days'],
    [-4, '0 min'],
    [12.9, '12 min'],
  ])('%d minutes reads "%s"', (minutes, text) => {
    expect(ageText(minutes)).toBe(text);
  });
});
