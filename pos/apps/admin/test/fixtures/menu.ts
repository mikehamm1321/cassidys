import { MenuDocumentSchema, type MenuDocument, type MenuDocumentInput } from '@cassidys/contracts';

/** A small valid menu for the editor tests (fake prices). */
export function smallMenuInput(): MenuDocumentInput {
  return {
    schemaVersion: 1,
    locationId: 'loc_test',
    currency: 'USD',
    status: 'placeholder',
    name: 'Test menu',
    taxCategories: [{ id: 'prepared_food', name: 'Prepared food', rateBps: 0 }],
    categories: [
      { id: 'pizza', name: 'Pizza', sortOrder: 1, kitchenStation: 'make_line' },
      { id: 'sides', name: 'Sides', sortOrder: 2 },
    ],
    items: [
      {
        id: 'pizza_cheese',
        categoryId: 'pizza',
        name: 'Build Your Own Pizza',
        kind: 'PIZZA',
        taxCategoryId: 'prepared_food',
        variants: [
          { id: 'small', sizeKey: 'small', name: 'Small', priceCents: 1099, sortOrder: 1 },
          { id: 'large', sizeKey: 'large', name: 'Large', priceCents: 1599, sortOrder: 2 },
        ],
        modifierGroupIds: ['toppings'],
      },
      {
        id: 'breadsticks',
        categoryId: 'sides',
        name: 'Breadsticks',
        kind: 'STANDARD',
        taxCategoryId: 'prepared_food',
        variants: [{ id: 'regular', sizeKey: 'regular', name: 'Regular', priceCents: 599 }],
      },
    ],
    modifierGroups: [
      {
        id: 'toppings',
        name: 'Toppings',
        minSelect: 0,
        maxSelect: null,
        modifierIds: ['pepperoni', 'mushroom'],
        portionable: true,
      },
    ],
    modifiers: [
      {
        id: 'pepperoni',
        name: 'Pepperoni',
        pricesBySize: { small: 125, large: 200 },
        allowsPortions: true,
        countsAsTopping: true,
      },
      {
        id: 'mushroom',
        name: 'Mushroom',
        pricesBySize: { small: 125, large: 200 },
        allowsPortions: true,
        countsAsTopping: true,
        printLabel: 'MUSH',
      },
    ],
    coupons: [
      {
        id: 'save5',
        code: 'SAVE5',
        description: '$5 off $25',
        type: 'FIXED',
        amountCents: 500,
        minSubtotalCents: 2500,
      },
    ],
  };
}

export function smallMenu(): MenuDocument {
  return MenuDocumentSchema.parse(smallMenuInput());
}
