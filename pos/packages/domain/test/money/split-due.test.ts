import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cents, MoneyError, splitDue, sum, MAX_SPLIT_WAYS, type Cents } from '../../src/money';

const c = (n: number): Cents => cents(n);
const refused = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof MoneyError ? error.code : `not a MoneyError: ${String(error)}`;
  }
  return 'accepted';
};

describe('splitDue: sharing what an order still owes (M6-T07)', () => {
  it('splits evenly, the odd cents on the last shares', () => {
    expect(splitDue(c(1000), { kind: 'EVEN', ways: 3 })).toEqual([333, 333, 334]);
    expect(splitDue(c(2599), { kind: 'EVEN', ways: 2 })).toEqual([1299, 1300]);
  });

  it('splits by amounts typed in; the last share is whatever is left', () => {
    expect(splitDue(c(2599), { kind: 'AMOUNTS', amounts: [c(1000), c(500)] })).toEqual([
      1000, 500, 1099,
    ]);
  });

  it('splits by item: each guest pays the share of the total their items carry', () => {
    // Two guests, items of 18.00 and 9.00 before tax; 29.36 due with tax.
    expect(splitDue(c(2936), { kind: 'ITEMS', groups: [c(1800), c(900)] })).toEqual([1957, 979]);
  });

  it('refuses a share nobody could pay: zero or less', () => {
    expect(refused(() => splitDue(c(2), { kind: 'EVEN', ways: 3 }))).toBe('INVALID_SPLIT');
    expect(refused(() => splitDue(c(1000), { kind: 'AMOUNTS', amounts: [c(1000)] }))).toBe(
      'INVALID_SPLIT',
    );
    expect(refused(() => splitDue(c(1000), { kind: 'AMOUNTS', amounts: [c(600), c(600)] }))).toBe(
      'INVALID_SPLIT',
    );
    expect(refused(() => splitDue(c(1000), { kind: 'AMOUNTS', amounts: [c(0)] }))).toBe(
      'INVALID_SPLIT',
    );
    expect(refused(() => splitDue(c(1000), { kind: 'AMOUNTS', amounts: [] }))).toBe(
      'INVALID_SPLIT',
    );
    expect(refused(() => splitDue(c(1000), { kind: 'ITEMS', groups: [c(500), c(0)] }))).toBe(
      'INVALID_SPLIT',
    );
    expect(refused(() => splitDue(c(1000), { kind: 'ITEMS', groups: [c(500)] }))).toBe(
      'INVALID_SPLIT',
    );
  });

  it('refuses nothing due, one way, and more ways than the limit', () => {
    expect(refused(() => splitDue(c(0), { kind: 'EVEN', ways: 2 }))).toBe('INVALID_SPLIT');
    expect(refused(() => splitDue(c(-500), { kind: 'EVEN', ways: 2 }))).toBe('INVALID_SPLIT');
    expect(refused(() => splitDue(c(1000), { kind: 'EVEN', ways: 1 }))).toBe('INVALID_SPLIT');
    expect(refused(() => splitDue(c(1000), { kind: 'EVEN', ways: 2.5 }))).toBe('INVALID_SPLIT');
    expect(refused(() => splitDue(c(100000), { kind: 'EVEN', ways: MAX_SPLIT_WAYS + 1 }))).toBe(
      'INVALID_SPLIT',
    );
  });

  const due = fc.integer({ min: 1, max: 5_000_000 }).map(c);

  it('property: an even split adds up to the cent and no two shares differ by more than one', () => {
    fc.assert(
      fc.property(due, fc.integer({ min: 2, max: MAX_SPLIT_WAYS }), (amount, ways) => {
        fc.pre(amount >= ways);
        const shares = splitDue(amount, { kind: 'EVEN', ways });
        expect(shares).toHaveLength(ways);
        expect(sum(shares)).toBe(amount);
        expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
        expect(Math.min(...shares)).toBeGreaterThan(0);
      }),
    );
  });

  it('property: a split by item adds up to the cent, every share positive, within a cent of its exact part', () => {
    fc.assert(
      fc.property(
        due,
        fc.array(fc.integer({ min: 1, max: 500_000 }).map(c), {
          minLength: 2,
          maxLength: MAX_SPLIT_WAYS,
        }),
        (amount, groups) => {
          let shares: Cents[];
          try {
            shares = splitDue(amount, { kind: 'ITEMS', groups });
          } catch (error) {
            // Only ever refused because a share would round to nothing.
            expect(error).toBeInstanceOf(MoneyError);
            return;
          }
          const weight = groups.reduce((n, g) => n + g, 0);
          expect(sum(shares)).toBe(amount);
          shares.forEach((share, i) => {
            expect(share).toBeGreaterThan(0);
            expect(Math.abs(share - (amount * groups[i]!) / weight)).toBeLessThan(1);
          });
        },
      ),
    );
  });

  it('property: a split by amounts keeps every typed amount and adds up to the cent', () => {
    fc.assert(
      fc.property(
        due,
        fc.array(fc.integer({ min: 1, max: 100_000 }).map(c), {
          minLength: 1,
          maxLength: MAX_SPLIT_WAYS - 1,
        }),
        (amount, amounts) => {
          const typed = amounts.reduce((n, a) => n + a, 0);
          if (typed >= amount) {
            expect(refused(() => splitDue(amount, { kind: 'AMOUNTS', amounts }))).toBe(
              'INVALID_SPLIT',
            );
            return;
          }
          const shares = splitDue(amount, { kind: 'AMOUNTS', amounts });
          expect(shares.slice(0, -1)).toEqual(amounts);
          expect(shares.at(-1)).toBe(amount - typed);
          expect(sum(shares)).toBe(amount);
        },
      ),
    );
  });
});
