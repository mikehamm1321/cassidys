import { describe, expect, it } from 'vitest';
import { diffMenus } from '../src/model/diff';
import { dollarsToCents, centsToDollars, bpsToPercent, percentToBps } from '../src/model/money';
import { IssueIndex, rowPathOf, sectionOf } from '../src/model/issues';
import { smallMenu } from './fixtures/menu';

describe('money text ⇄ cents', () => {
  it('parses dollars exactly, without floating point', () => {
    expect(dollarsToCents('2.25')).toEqual({ ok: true, cents: 225 });
    expect(dollarsToCents('15.99')).toEqual({ ok: true, cents: 1599 });
    expect(dollarsToCents('0.1')).toEqual({ ok: true, cents: 10 });
    expect(dollarsToCents(' $1,234.5 ')).toEqual({ ok: true, cents: 123_450 });
    expect(dollarsToCents('12')).toEqual({ ok: true, cents: 1200 });
    expect(centsToDollars(225)).toBe('2.25');
    expect(centsToDollars(5)).toBe('0.05');
  });

  it('rejects blanks, letters, three decimals and negatives with a plain reason', () => {
    expect(dollarsToCents('').ok).toBe(false);
    expect(dollarsToCents('abc').ok).toBe(false);
    expect(dollarsToCents('1.005').ok).toBe(false);
    expect(dollarsToCents('-2').ok).toBe(false);
    expect(dollarsToCents('2.')).toEqual({
      ok: false,
      reason: 'Enter dollars and cents, like 12.50',
    });
  });

  it('converts percentages to basis points and back', () => {
    expect(percentToBps('8.25')).toEqual({ ok: true, bps: 825 });
    expect(percentToBps('10')).toEqual({ ok: true, bps: 1000 });
    expect(bpsToPercent(825)).toBe('8.25%');
    expect(bpsToPercent(1000)).toBe('10%');
    expect(bpsToPercent(1050)).toBe('10.5%');
  });

  it('refuses a third decimal and four whole digits (audit 2026-11-19 regression)', () => {
    expect(percentToBps('8.255')).toEqual({ ok: false, reason: 'Enter a percentage like 8.25' });
    expect(percentToBps('1000')).toEqual({ ok: false, reason: 'Enter a percentage like 8.25' });
  });
});

describe('diffMenus', () => {
  it('names added, removed and changed things', () => {
    const published = smallMenu();
    const draft = smallMenu();
    draft.modifiers[0]!.pricesBySize = { small: 125, large: 225 };
    draft.items[0]!.variants[1]!.priceCents = 1699;
    draft.items[1]!.available = false;
    draft.coupons = [];
    draft.categories.push({ id: 'drinks', name: 'Drinks', sortOrder: 3, active: true });

    const texts = diffMenus(published, draft).map((c) => c.text);
    expect(texts).toContain('Pepperoni large price $2.00 → $2.25');
    expect(texts).toContain('Build Your Own Pizza › Large price $15.99 → $16.99');
    expect(texts).toContain('Breadsticks available (86) yes → no');
    expect(texts).toContain('Removed coupon SAVE5');
    expect(texts).toContain('Added category Drinks');
    expect(texts).toHaveLength(5);
  });

  it('treats everything as added when nothing is published, and reports no changes for identical menus', () => {
    const draft = smallMenu();
    const fresh = diffMenus(undefined, draft);
    expect(fresh.filter((c) => c.kind === 'added').map((c) => c.text)).toEqual(
      expect.arrayContaining(['Added item Build Your Own Pizza', 'Added coupon SAVE5']),
    );
    expect(diffMenus(smallMenu(), smallMenu())).toEqual([]);
  });

  it('falls back to a path for unnamed data such as hours', () => {
    const draft = smallMenu();
    draft.hours = { MON: [{ open: '11:00', close: '22:00' }] };
    const [change] = diffMenus(smallMenu(), draft);
    expect(change?.section).toBe('hours');
    expect(change?.text).toContain('store hours MON');
    expect(change?.text).toContain('(none) →');
  });
});

describe('issue paths', () => {
  it('maps issue paths to rows and sections', () => {
    expect(rowPathOf('items.3.variants.1.priceCents')).toBe('items.3');
    expect(rowPathOf('policies.halfPortionFactor.numerator')).toBe('policies');
    expect(sectionOf('modifiers.2.pricesBySize.large')).toBe('modifiers');
    expect(sectionOf('name')).toBe('details');
    const index = new IssueIndex([
      { path: 'items.3.variants.1.priceCents', message: 'too small' },
      { path: 'items.3', message: 'bad item' },
      { path: 'coupons.0.code', message: 'bad code' },
    ]);
    expect(index.forRow('items.3')).toEqual([
      { path: 'variants.1.priceCents', message: 'too small' },
      { path: '', message: 'bad item' },
    ]);
    expect(index.countFor('coupons')).toBe(1);
    expect(index.countFor('items')).toBe(2);
  });
});
