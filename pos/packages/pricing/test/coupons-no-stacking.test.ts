import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  MenuDocumentSchema,
  PricingContextSchema,
  type MenuDocument,
  type QuoteOk,
  type QuoteResult,
} from '@cassidys/contracts';
import { cassidysMenu, cassidysMenuInput, menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';

/**
 * Owner, 2026-11-14 (Q-73): "coupons do not get stacked, so if they have a $3 off XL, it only
 * applies once per pizza", and ">10% needs manager". Two opt-in coupon fields carry the rule
 * (`amountOff: 'ONE_UNIT'`, `exclusive`); menus without them price exactly as before.
 */
function menu(): MenuDocument {
  return menuBuilder('loc_test')
    .taxCategory('food', 0)
    .category('pizza')
    .category('drinks')
    .pizza('pizza_cheese', {
      name: 'Cheese Pizza',
      prices: { medium: 1299, large: 1599, xlarge: 1899 },
    })
    .pizza('pizza_combo', {
      name: 'Combination',
      prices: { medium: 1999, large: 2399, xlarge: 2799 },
    })
    .item('soda_2l', { name: '2-Liter Soda', categoryId: 'drinks', prices: { regular: 349 } })
    .coupon('xl3off', {
      code: 'XL3OFF',
      description: '$3.00 off an Extra Large pizza',
      type: 'FIXED',
      amountCents: 300,
      amountOff: 'ONE_UNIT',
      exclusive: true,
      appliesTo: { categoryIds: ['pizza'], sizeKeys: ['xlarge'] },
    })
    .coupon('xl3spread', {
      code: 'XL3SPREAD',
      description: '$3.00 off Extra Large pizzas (old reading)',
      type: 'FIXED',
      amountCents: 300,
      appliesTo: { categoryIds: ['pizza'], sizeKeys: ['xlarge'] },
    })
    .coupon('big', {
      code: 'BIG',
      description: '$50 off one pizza',
      type: 'FIXED',
      amountCents: 5000,
      amountOff: 'ONE_UNIT',
      exclusive: true,
      appliesTo: { categoryIds: ['pizza'] },
    })
    .coupon('ten', {
      code: 'TEN',
      description: '10% discount',
      type: 'PERCENT',
      percentBps: 1000,
      exclusive: true,
    })
    .coupon('fifteen', {
      code: 'FIFTEEN',
      description: '15% school discount',
      type: 'PERCENT',
      percentBps: 1500,
      exclusive: true,
    })
    .coupon('stacky', {
      code: 'STACKY',
      description: 'Stackable $1',
      type: 'FIXED',
      amountCents: 100,
      stackable: true,
    })
    .coupon('stacky2', {
      code: 'STACKY2',
      description: 'Stackable $2',
      type: 'FIXED',
      amountCents: 200,
      stackable: true,
    })
    .coupon('loose', {
      code: 'LOOSE',
      description: '$1 off, combines with a staff discount',
      type: 'FIXED',
      amountCents: 100,
    })
    .policies({ couponStacking: 'ANY' })
    .build();
}

const ctx = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

interface Line {
  lineId: string;
  itemId: string;
  variantId: string;
  quantity?: number;
}
const L = (lineId: string, itemId: string, variantId: string, quantity = 1): Line => ({
  lineId,
  itemId,
  variantId,
  quantity,
});

function quote(
  lines: Line[],
  codes: string[] = [],
  opts: { manual?: unknown; doc?: MenuDocument; channel?: string } = {},
): QuoteResult {
  return price(
    CartSchema.parse({ lines, couponCodes: codes, manualDiscount: opts.manual }),
    opts.doc ?? menu(),
    opts.channel === undefined
      ? ctx
      : PricingContextSchema.parse({ ...ctx, channel: opts.channel }),
  );
}
function ok(r: QuoteResult): QuoteOk {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}
const errs = (r: QuoteResult): string[] =>
  r.ok ? [] : r.errors.map((e) => `${e.code}: ${e.message}`);

describe('a $ off coupon comes off one pizza, once (amountOff ONE_UNIT)', () => {
  it('two XL pizzas on two lines: $3 off, on one of them', () => {
    const r = ok(
      quote([L('a', 'pizza_cheese', 'xlarge'), L('b', 'pizza_cheese', 'xlarge')], ['XL3OFF']),
    );
    expect(r.discountCents).toBe(300);
    expect(r.adjustments).toEqual([
      {
        id: 'coupon:xl3off',
        kind: 'COUPON',
        code: 'XL3OFF',
        label: '$3.00 off an Extra Large pizza',
        cents: -300,
        lineIds: ['a'],
        requiresManager: false,
      },
    ]);
    // Equal prices: the first line by id, whatever the cart order.
    const reversed = ok(
      quote([L('b', 'pizza_cheese', 'xlarge'), L('a', 'pizza_cheese', 'xlarge')], ['XL3OFF']),
    );
    expect(reversed.lines.find((l) => l.lineId === 'a')?.discountCents).toBe(300);
    expect(reversed.lines.find((l) => l.lineId === 'b')?.discountCents).toBe(0);
  });

  it('two XL pizzas on one line (quantity 2): still $3 off', () => {
    const r = ok(quote([L('a', 'pizza_cheese', 'xlarge', 2)], ['XL3OFF']));
    expect(r.subtotalCents).toBe(3798);
    expect(r.discountCents).toBe(300);
    expect(r.lines[0]?.taxableCents).toBe(3498);
  });

  it('takes it off the dearest qualifying pizza, never a pizza of another size', () => {
    const r = ok(
      quote(
        [
          L('a', 'pizza_cheese', 'xlarge'),
          L('b', 'pizza_combo', 'xlarge'),
          L('c', 'pizza_combo', 'large'),
        ],
        ['XL3OFF'],
      ),
    );
    expect(r.adjustments[0]).toMatchObject({ cents: -300, lineIds: ['b'] });
    expect(r.lines.map((l) => [l.lineId, l.discountCents])).toEqual([
      ['a', 0],
      ['b', 300],
      ['c', 0],
    ]);
  });

  it('never takes more than the one pizza costs', () => {
    const r = ok(quote([L('a', 'pizza_cheese', 'medium', 3)], ['BIG']));
    expect(r.discountCents).toBe(1299);
    expect(r.totalCents).toBe(1299 * 2);
  });

  it('without the field a $ off coupon spreads as before', () => {
    const r = ok(
      quote([L('a', 'pizza_cheese', 'xlarge'), L('b', 'pizza_combo', 'xlarge')], ['XL3SPREAD']),
    );
    expect(r.adjustments[0]).toMatchObject({ cents: -300, lineIds: ['a', 'b'] });
    expect(r.lines.every((l) => l.discountCents > 0)).toBe(true);
  });
});

describe('an exclusive coupon is the only discount on the order', () => {
  it('refuses a second code, even one marked stackable and even under ANY', () => {
    expect(errs(quote([L('a', 'pizza_cheese', 'xlarge')], ['XL3OFF', 'TEN']))).toEqual([
      'COUPON_STACKING: TEN cannot be combined with XL3OFF; use one of them',
    ]);
    expect(errs(quote([L('a', 'pizza_cheese', 'xlarge')], ['STACKY', 'XL3OFF']))).toEqual([
      'COUPON_STACKING: XL3OFF cannot be combined with STACKY; use one of them',
    ]);
    // Coupons without the flag keep the menu's own stacking policy (ANY here).
    expect(ok(quote([L('a', 'pizza_cheese', 'xlarge')], ['STACKY', 'STACKY2'])).discountCents).toBe(
      300,
    );
  });

  it('refuses a staff manual discount on top of it', () => {
    const r = quote([L('a', 'pizza_cheese', 'large')], ['TEN'], {
      manual: { kind: 'PERCENT', bps: 500, reason: 'regular' },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toEqual([
      expect.objectContaining({
        code: 'COUPON_STACKING',
        path: 'manualDiscount',
        message: 'A staff discount cannot be combined with TEN; use one of them',
      }),
    ]);
    expect(
      errs(
        quote([L('a', 'pizza_cheese', 'xlarge')], ['XL3OFF'], {
          manual: { kind: 'AMOUNT', cents: 100, reason: 'regular' },
        }),
      )[0],
    ).toMatch(/^COUPON_STACKING: A staff discount cannot be combined with XL3OFF/);
  });

  it('a manual discount alone, or with a coupon not marked exclusive, still applies', () => {
    const alone = ok(
      quote([L('a', 'pizza_cheese', 'large')], [], {
        manual: { kind: 'PERCENT', bps: 1000, reason: 'regular' },
      }),
    );
    expect(alone.discountCents).toBe(160);
    const loose = ok(
      quote([L('a', 'pizza_cheese', 'large')], ['LOOSE'], {
        manual: { kind: 'AMOUNT', cents: 100, reason: 'regular' },
      }),
    );
    expect(loose.discountCents).toBe(200);
  });
});

describe('a percent coupon over the staff limit needs a manager (Q-07)', () => {
  it('flags 15% and not 10% (the limit is "more than 10%")', () => {
    const fifteen = ok(quote([L('a', 'pizza_cheese', 'large')], ['FIFTEEN']));
    expect(fifteen.adjustments[0]).toMatchObject({ cents: -240, requiresManager: true });
    expect(fifteen.warnings).toContain(
      'FIFTEEN is more than the staff discount limit; a manager PIN is required',
    );
    const ten = ok(quote([L('a', 'pizza_cheese', 'large')], ['TEN']));
    expect(ten.adjustments[0]).toMatchObject({ cents: -160, requiresManager: false });
    expect(ten.warnings.filter((w) => w.includes('manager'))).toEqual([]);
    const fixed = ok(quote([L('a', 'pizza_cheese', 'xlarge')], ['XL3OFF']));
    expect(fixed.adjustments[0]?.requiresManager).toBe(false);
  });
});

describe("Cassidy's coupons (owner, 2026-11-14)", () => {
  const cassidys = cassidysMenu('loc_test');
  const pizza = (lineId: string, variantId: string, quantity = 1) =>
    L(lineId, 'pizza_cheese', variantId, quantity);

  it('every coupon is exclusive; the three $ off ones come off one pizza', () => {
    const byCode = new Map(cassidys.coupons.map((c) => [c.code, c]));
    for (const code of ['XL3OFF', 'LG2OFF', 'MED1OFF']) {
      expect(byCode.get(code)).toMatchObject({ amountOff: 'ONE_UNIT', exclusive: true });
    }
    for (const code of ['OTHER10', 'SCHOOL15', 'BUSINESS15', 'EMPLOYEE20']) {
      expect(byCode.get(code)).toMatchObject({ exclusive: true, channels: ['COUNTER', 'PHONE'] });
    }
  });

  it('two XL pizzas with XL3OFF: $3 off', () => {
    const r = ok(
      quote([pizza('a', 'xlarge'), pizza('b', 'xlarge')], ['XL3OFF'], { doc: cassidys }),
    );
    expect(r.discountCents).toBe(300);
  });

  it('the four percent discounts are for staff only: refused on the website and marketplaces', () => {
    for (const code of ['OTHER10', 'SCHOOL15', 'BUSINESS15', 'EMPLOYEE20']) {
      for (const channel of ['WEB', 'MARKETPLACE', 'AI_PHONE']) {
        expect(errs(quote([pizza('a', 'large')], [code], { doc: cassidys, channel }))).toEqual([
          `COUPON_NOT_ELIGIBLE: ${code} cannot be used via ${channel}`,
        ]);
      }
      expect(ok(quote([pizza('a', 'large')], [code], { doc: cassidys, channel: 'PHONE' })).ok).toBe(
        true,
      );
    }
    // The $ off coupons are unchanged online.
    expect(
      ok(quote([pizza('a', 'large')], ['LG2OFF'], { doc: cassidys, channel: 'WEB' })).discountCents,
    ).toBe(200);
  });

  it('15% and 20% need a manager, 10% and the $ off coupons do not', () => {
    const flag = (code: string, size = 'large') =>
      ok(quote([pizza('a', size)], [code], { doc: cassidys })).adjustments[0]?.requiresManager;
    expect(flag('SCHOOL15')).toBe(true);
    expect(flag('BUSINESS15')).toBe(true);
    expect(flag('EMPLOYEE20')).toBe(true);
    expect(flag('OTHER10')).toBe(false);
    expect(flag('LG2OFF')).toBe(false);
    expect(flag('XL3OFF', 'xlarge')).toBe(false);
    expect(flag('MED1OFF', 'medium')).toBe(false);
  });

  it('a coupon and a staff discount do not combine', () => {
    expect(
      errs(
        quote([pizza('a', 'large')], ['LG2OFF'], {
          doc: cassidys,
          manual: { kind: 'PERCENT', bps: 1000, reason: 'regular' },
        }),
      ),
    ).toEqual([
      'COUPON_STACKING: A staff discount cannot be combined with LG2OFF; use one of them',
    ]);
  });
});

describe('the coupon fields are checked with the menu', () => {
  it('amountOff belongs to a FIXED coupon only', () => {
    const input = cassidysMenuInput('loc_test');
    const coupons = [
      ...(input.coupons ?? []),
      {
        id: 'odd',
        code: 'ODD',
        description: 'Odd',
        type: 'PERCENT' as const,
        percentBps: 500,
        amountOff: 'ONE_UNIT' as const,
      },
    ];
    const parsed = MenuDocumentSchema.safeParse({ ...input, coupons });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.issues.map((i) => i.message)).toContain(
        'amountOff is only for a FIXED coupon',
      );
  });
});
