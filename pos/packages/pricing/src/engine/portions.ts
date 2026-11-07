import type { MenuPolicies, ModifierAction, Portion } from '@cassidys/contracts';
import { applyFactor, cents, type Cents } from '@cassidys/domain';

/** Share of a pizza each portion covers, in twelfths (halves 6, thirds 4, quarters 3). */
export const PORTION_TWELFTHS: Record<Portion, number> = {
  WHOLE: 12,
  LEFT: 6,
  RIGHT: 6,
  Q1: 3,
  Q2: 3,
  Q3: 3,
  Q4: 3,
  T1: 4,
  T2: 4,
  T3: 4,
};

const PORTION_FRACTION: Record<Portion, { num: number; den: number }> = {
  WHOLE: { num: 1, den: 1 },
  LEFT: { num: 1, den: 2 },
  RIGHT: { num: 1, den: 2 },
  Q1: { num: 1, den: 4 },
  Q2: { num: 1, den: 4 },
  Q3: { num: 1, den: 4 },
  Q4: { num: 1, den: 4 },
  T1: { num: 1, den: 3 },
  T2: { num: 1, den: 3 },
  T3: { num: 1, den: 3 },
};

export const PORTION_LABEL: Record<Portion, string> = {
  WHOLE: '',
  LEFT: 'left half',
  RIGHT: 'right half',
  Q1: 'quarter 1',
  Q2: 'quarter 2',
  Q3: 'quarter 3',
  Q4: 'quarter 4',
  T1: 'third 1',
  T2: 'third 2',
  T3: 'third 3',
};

/**
 * Price of one portion of a topping (BLUEPRINT §9.3, Q-02, ADR-0011).
 * FLAT_HALF (Cassidy's): any section topping costs `whole × halfPortionFactor`,
 * whether it sits on a half, a third or a quarter. BY_FRACTION: smaller
 * portions scale from the half, so the default ½ gives ¼ for a quarter.
 * Rounded half-up to the cent.
 */
export function portionPrice(wholeCents: number, portion: Portion, policies: MenuPolicies): Cents {
  const whole = cents(wholeCents);
  if (portion === 'WHOLE') return whole;
  const { numerator, denominator } = policies.halfPortionFactor;
  if (policies.partialToppingPricing === 'FLAT_HALF') {
    return applyFactor(whole, numerator, denominator, 'HALF_UP');
  }
  const { num, den } = PORTION_FRACTION[portion];
  return applyFactor(whole, num * 2 * numerator, den * denominator, 'HALF_UP');
}

export interface ActionEffect {
  /** How many portion-prices to charge. */
  chargedPortions: number;
  /** How many portions count toward N-topping rules. */
  countedPortions: number;
  /** Prefix for explanation labels ("Extra Pepperoni"). */
  labelPrefix: string;
}

/**
 * What an action means in money and in topping counts (BLUEPRINT §9.3, Q-04).
 * `included` is true when the topping is already part of the item (a
 * specialty recipe or a group default), so the first portion is already paid.
 */
export function actionEffect(
  action: ModifierAction,
  included: boolean,
  policies: MenuPolicies,
): ActionEffect {
  const presence = included ? 0 : 1;
  switch (action) {
    case 'ADD':
      return { chargedPortions: presence, countedPortions: presence, labelPrefix: '' };
    case 'ON_SIDE':
      return { chargedPortions: presence, countedPortions: presence, labelPrefix: 'Side of ' };
    case 'LIGHT':
      return {
        chargedPortions: policies.lightPricing === 'FREE' ? 0 : presence,
        countedPortions: presence,
        labelPrefix: 'Light ',
      };
    case 'EXTRA':
      return {
        chargedPortions: presence + policies.extraCountsAsToppings,
        countedPortions: presence + policies.extraCountsAsToppings,
        labelPrefix: 'Extra ',
      };
    case 'DOUBLE':
      return {
        chargedPortions: Math.max(0, policies.doubleCountsAsToppings - (included ? 1 : 0)),
        countedPortions: Math.max(0, policies.doubleCountsAsToppings - (included ? 1 : 0)),
        labelPrefix: 'Double ',
      };
    case 'REMOVE':
      return { chargedPortions: 0, countedPortions: 0, labelPrefix: 'No ' };
    case 'SUBSTITUTE':
      // Priced by the specialty stage (M2-T06); treated as an add of the new topping here.
      return { chargedPortions: presence, countedPortions: presence, labelPrefix: 'Substitute ' };
  }
}

/** Kitchen ticket prefix for an action (the printing layer adds emphasis). */
export const ACTION_PRINT_PREFIX: Record<ModifierAction, string> = {
  ADD: '',
  REMOVE: 'NO ',
  LIGHT: 'LIGHT ',
  EXTRA: 'XTRA ',
  DOUBLE: 'DBL ',
  SUBSTITUTE: 'SUB ',
  ON_SIDE: 'SIDE ',
};
