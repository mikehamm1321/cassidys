import { describe, expect, it } from 'vitest';
import * as money from '../../src/money';

describe('money index', () => {
  it('re-exports every public function and constant', () => {
    const expected = [
      'MoneyError',
      'ZERO',
      'cents',
      'isCents',
      'assertCents',
      'centsFromBigInt',
      'toBigInt',
      'magnitude',
      'add',
      'subtract',
      'sum',
      'negate',
      'multiplyByQuantity',
      'compare',
      'min',
      'max',
      'abs',
      'DEFAULT_ROUNDING_MODE',
      'BASIS_POINTS_PER_UNIT',
      'divideRounded',
      'percentOf',
      'applyFactor',
      'allocate',
      'allocateByWeights',
      'allocateByAmounts',
      'formatCents',
      'centsToDecimalString',
      'parseDecimalToCents',
    ] as const;
    for (const name of expected) {
      expect(money, name).toHaveProperty(name);
    }
  });
});
