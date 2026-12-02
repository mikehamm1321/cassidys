import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import type { CartLine, MenuDocument, MenuItem, QuoteOk, QuoteResult } from '@cassidys/contracts';
import { PizzaBuilder } from '../../src/builder';
// `@cassidys/testing` is not a dependency of the POS app yet; the real menu is imported by path.
import { cassidysMenu } from '@cassidys/testing';

export const menu: MenuDocument = cassidysMenu();

export function item(id: string): MenuItem {
  const found = menu.items.find((i) => i.id === id);
  if (found === undefined) throw new Error(`no item ${id} in the test menu`);
  return found;
}

/** Canned hub answer: a plausible breakdown, never computed from the menu. */
export function okQuote(line: CartLine, unitCents = 2499): QuoteOk {
  const extendedCents = unitCents * line.quantity;
  return {
    ok: true,
    lines: [
      {
        lineId: line.lineId ?? 'tmp',
        itemId: line.itemId,
        itemName: 'Pizza',
        variantId: line.variantId,
        variantName: 'Large',
        sizeKey: 'large',
        quantity: line.quantity,
        taxCategoryId: 'prepared_food',
        components: [
          { kind: 'BASE', label: 'Large Cheese Pizza', cents: 2189 },
          { kind: 'MODIFIER', label: 'Pepperoni', cents: 310 },
          { kind: 'INCLUDED', label: 'Regular crust', cents: 0 },
        ],
        unitCents,
        extendedCents,
        discountCents: 0,
        taxableCents: extendedCents,
        toppingCount: 1,
        kitchen: { name: 'Large Cheese Pizza', modifiers: [] },
      },
    ],
    adjustments: [],
    fees: [],
    taxes: [],
    subtotalCents: extendedCents,
    discountCents: 0,
    feeCents: 0,
    taxCents: 0,
    totalCents: extendedCents,
    explanation: [],
    complimentary: [],
    suggestions: [],
    warnings: [],
  };
}

export interface FakeQuote {
  quote: (line: CartLine) => Promise<QuoteResult>;
  /** Every line the builder asked to price, oldest first. */
  lines: CartLine[];
  last: () => CartLine;
}

/** Records what it is asked to price; `failWhen` returns an error message to refuse a line. */
export function fakeQuote(failWhen?: (line: CartLine) => string | null): FakeQuote {
  const lines: CartLine[] = [];
  return {
    lines,
    last: () => {
      const line = lines[lines.length - 1];
      if (line === undefined) throw new Error('quote was never called');
      return line;
    },
    quote: (line) => {
      lines.push(line);
      const failure = failWhen?.(line) ?? null;
      if (failure !== null) {
        return Promise.resolve({
          ok: false,
          errors: [{ code: 'MODIFIER_NOT_ALLOWED', message: failure, suggestions: [] }],
        });
      }
      return Promise.resolve(okQuote(line));
    },
  };
}

export interface Harness {
  fake: FakeQuote;
  onDone: ReturnType<typeof vi.fn<(line: CartLine) => void>>;
  onCancel: ReturnType<typeof vi.fn<() => void>>;
  root: HTMLElement;
  size: (name: string) => void;
  option: (group: string, name: string) => void;
  split: (name: 'Whole' | 'Halves' | 'Thirds' | 'Quarters') => void;
  section: (name: string) => void;
  pizza: (name: string) => void;
  /** Tap a topping tile in the matrix. */
  tap: (name: string) => void;
  topping: (name: string) => HTMLButtonElement;
  /** Open the "…" sheet for a topping and press one of its buttons. */
  more: (name: string, choice: string) => void;
  doneButton: () => HTMLButtonElement;
  /** Wait for the live price, press Done, return the line handed back. */
  finish: () => Promise<CartLine>;
}

const group = (name: string) => within(screen.getByRole('group', { name }));
/** Tile names run label and detail together ("Large$21.89"): match the label and whatever follows. */
const starts = (text: string) =>
  new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z])`);

export function renderBuilder(
  itemId: string,
  options: { initial?: CartLine; failWhen?: (line: CartLine) => string | null } = {},
): Harness {
  const fake = fakeQuote(options.failWhen);
  const onDone = vi.fn<(line: CartLine) => void>();
  const onCancel = vi.fn<() => void>();
  render(
    <PizzaBuilder
      menu={menu}
      item={item(itemId)}
      {...(options.initial === undefined ? {} : { initial: options.initial })}
      quote={fake.quote}
      onDone={onDone}
      onCancel={onCancel}
    />,
  );
  const root = screen.getByRole('region', { name: 'Pizza builder' });
  const press = (groupName: string, name: string) => {
    fireEvent.click(group(groupName).getByRole('button', { name: starts(name) }));
  };
  const topping = (name: string) =>
    group('Toppings').getByRole<HTMLButtonElement>('button', { name: starts(name) });
  const doneButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Done' });
  return {
    fake,
    onDone,
    onCancel,
    root,
    size: (name) => {
      press('Size', name);
    },
    option: (groupName, name) => {
      press(groupName, name);
    },
    split: (name) => {
      press('Split', name);
    },
    section: (name) => {
      press('Section', name);
    },
    pizza: (name) => {
      press('Pizza', name);
    },
    tap: (name) => {
      fireEvent.click(topping(name));
    },
    topping,
    more: (name, choice) => {
      fireEvent.click(screen.getByRole('button', { name: `More for ${name}` }));
      const dialog = screen.getByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: choice }));
    },
    doneButton,
    finish: async () => {
      await waitFor(() => {
        if (doneButton().disabled) throw new Error('Done is still disabled');
      });
      fireEvent.click(doneButton());
      const line = onDone.mock.calls[0]?.[0];
      if (line === undefined) throw new Error('onDone was not called');
      return line;
    },
  };
}

/** Builder-emitted modifier shape. */
export const mod = (
  modifierId: string,
  action: CartLine['modifiers'][number]['action'] = 'ADD',
  portion: CartLine['modifiers'][number]['portion'] = 'WHOLE',
) => ({ modifierId, action, portion, quantity: 1 });

export const hold = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
