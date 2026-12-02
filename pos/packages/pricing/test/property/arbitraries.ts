/**
 * fast-check arbitraries for the pricing engine (M2-T14).
 *
 * `arbCart` builds carts that are VALID by construction against a menu: items
 * that are active, available and on the channel; one of the item's variants;
 * modifiers drawn only from the item's groups, respecting min/max selections,
 * `portionable`/`allowsPortions`/`portionModes`, `allowsExtra`, the REMOVE and
 * SUBSTITUTE preconditions; quantities 1–5; optional half-and-half between
 * pizzas that share a size; an optional coupon code the cart is (conservatively)
 * known to qualify for; an optional manual discount.
 *
 * `arbMutatedCart` takes a valid cart and breaks exactly one rule on purpose,
 * naming the error code the engine must report.
 *
 * Nothing here computes a price. The only engine internals used are the pure
 * calendar helpers (`localParts`, `inDailyWindow`, `inDateRange`), so coupon
 * windows are read the same way the engine reads them.
 */
import * as fc from 'fast-check';
import {
  MenuDocumentSchema,
  PricingContextSchema,
  type Adjustment,
  type Cart,
  type CartLine,
  type CartModifier,
  type Fee,
  type ItemSelector,
  type MenuCoupon,
  type MenuDocument,
  type MenuItem,
  type MenuModifier,
  type MenuModifierGroup,
  type MenuVariant,
  type ModifierAction,
  type Portion,
  type PricedLine,
  type PricingContext,
  type PricingErrorCode,
  type QuoteOk,
  type QuoteResult,
  type TaxLine,
} from '@cassidys/contracts';
import { placeholderMenu, placeholderMenuInput } from '@cassidys/testing';
import { inDailyWindow, inDateRange, localParts } from '../../src/engine/time';
import { indexMenu, type MenuIndex } from '../../src/index';

// ---- fixtures ------------------------------------------------------------------

/** A menu plus its index, built once per test file. */
export interface Fixture {
  name: string;
  menu: MenuDocument;
  index: MenuIndex;
  /** Keeps fast-check counterexamples readable: the menu is not printed, only its name. */
  [fc.toStringMethod]: () => string;
}

export function fixture(name: string, menu: MenuDocument): Fixture {
  return {
    name,
    menu,
    index: indexMenu(menu),
    [fc.toStringMethod]: () => `Fixture(${name})`,
  };
}

/** Instants inside the placeholder hours (Pacific time; DST ended 2026-11-01). */
export const INSTANTS = {
  /** Saturday 19:00: no price rule, no automatic deal. */
  SAT_EVENING: '2026-11-07T19:00:00-08:00',
  /** Sunday 13:00. */
  SUN_AFTERNOON: '2026-11-08T13:00:00-08:00',
  /** Monday 19:00: the MONDAYMED automatic deal is active. */
  MON_EVENING: '2026-11-09T19:00:00-08:00',
  /** Tuesday 12:30: the lunch price rule overrides the small cheese pizza. */
  TUE_LUNCH: '2026-11-10T12:30:00-08:00',
} as const;
const INSTANT_LIST = Object.values(INSTANTS);

type ContextOverrides = Partial<
  Pick<
    PricingContext,
    'locationId' | 'at' | 'channel' | 'fulfillmentType' | 'deliveryZoneId' | 'isFirstOrder'
  >
>;

/** A parsed PricingContext: Saturday evening, counter pickup, unless overridden. */
export function context(overrides: ContextOverrides = {}): PricingContext {
  return PricingContextSchema.parse({
    locationId: 'loc_placeholder',
    at: INSTANTS.SAT_EVENING,
    channel: 'COUNTER',
    fulfillmentType: 'PICKUP',
    ...overrides,
  });
}

/** The placeholder menu with non-zero tax rates, a service fee, a taxable delivery fee and a removal credit. */
export function taxedPlaceholderMenu(): MenuDocument {
  const input = placeholderMenuInput();
  input.taxCategories = input.taxCategories.map((t) => ({
    ...t,
    rateBps: t.id === 'non_taxable' ? 0 : t.id === 'beverage' ? 1000 : 825,
  }));
  input.delivery = {
    zones: input.delivery?.zones ?? [],
    feeTaxable: true,
    taxCategoryId: 'prepared_food',
  };
  input.policies = { serviceFeeBps: 300, removalCreditCents: 50 };
  return MenuDocumentSchema.parse(input);
}

/** The placeholder menu under the non-default policy answers (Q-02…Q-05). */
export function exoticPlaceholderMenu(): MenuDocument {
  const input = placeholderMenuInput();
  input.taxCategories = input.taxCategories.map((t) => ({ ...t, rateBps: 737 }));
  input.policies = {
    splitPricing: 'SUM_OF_HALVES',
    halfPortionFactor: { numerator: 1, denominator: 1 },
    portionModes: ['WHOLE', 'LEFT', 'RIGHT', 'Q1', 'Q2', 'Q3', 'Q4', 'T1', 'T2', 'T3'],
    extraCountsAsToppings: 2,
    doubleCountsAsToppings: 3,
    lightPricing: 'FREE',
    substitutionEqualOrLowerTier: 'FULL_PRICE',
    substitutionHigherTier: 'CHARGE_DIFFERENCE',
    couponStacking: 'ANY',
  };
  return MenuDocumentSchema.parse(input);
}

/** The three placeholder-based menus the properties run against. */
export function placeholderFixtures(): Fixture[] {
  return [
    fixture('placeholder', placeholderMenu()),
    fixture('taxed', taxedPlaceholderMenu()),
    fixture('exotic', exoticPlaceholderMenu()),
  ];
}

export function arbFixture(fixtures: readonly Fixture[]): fc.Arbitrary<Fixture> {
  return fc.constantFrom(...fixtures);
}

export interface ContextOptions {
  /** Also generate DELIVERY contexts with one of the menu's zones. */
  delivery?: boolean;
  /** Restrict the instants (default: all of `INSTANTS`). */
  instants?: readonly string[];
}

export function arbContext(fx: Fixture, opts: ContextOptions = {}): fc.Arbitrary<PricingContext> {
  const at = fc.constantFrom(...(opts.instants ?? INSTANT_LIST));
  const channel = fc.constantFrom('COUNTER' as const, 'PHONE' as const, 'WEB' as const);
  const nonDelivery = fc
    .record({
      at,
      channel,
      fulfillmentType: fc.constantFrom('PICKUP' as const, 'DINE_IN' as const),
    })
    .map((o) => context(o));
  const zones = fx.menu.delivery.zones.filter((z) => z.active).map((z) => z.id);
  if (opts.delivery !== true || zones.length === 0) return nonDelivery;
  const delivery = fc
    .record({ at, channel, deliveryZoneId: fc.constantFrom(...zones) })
    .map((o) => context({ ...o, fulfillmentType: 'DELIVERY' }));
  return fc.oneof({ arbitrary: nonDelivery, weight: 3 }, { arbitrary: delivery, weight: 1 });
}

// ---- menu lookups ----------------------------------------------------------------

export interface Orderable {
  item: MenuItem;
  variant: MenuVariant;
}

function tierRank(tier: MenuModifier['tier']): number {
  return tier === 'A' ? 1 : tier === 'B' ? 2 : 3;
}

function recipeOf(item: MenuItem): Set<string> {
  return new Set(item.recipe?.includedModifierIds ?? []);
}

function selectable(group: MenuModifierGroup, index: MenuIndex): MenuModifier[] {
  return group.modifierIds
    .map((id) => index.modifiers.get(id))
    .filter((m): m is MenuModifier => m !== undefined && m.active && m.available);
}

/** Can this item be ordered on this channel with some valid selection? */
function isOrderable(item: MenuItem, ctx: PricingContext, index: MenuIndex): boolean {
  if (!item.active || !item.available) return false;
  if (item.channels !== undefined && !item.channels.includes(ctx.channel)) return false;
  return index
    .groupsForItem(item)
    .every(
      (g) =>
        g.defaultModifierIds.length >= g.minSelect || selectable(g, index).length >= g.minSelect,
    );
}

/** Every (item, variant) a customer could order right now. */
export function orderables(fx: Fixture, ctx: PricingContext): Orderable[] {
  return fx.menu.items
    .filter((item) => isOrderable(item, ctx, fx.index))
    .flatMap((item) => item.variants.map((variant) => ({ item, variant })));
}

/** Pizzas grouped by size key, for half-and-half. */
export function pizzasBySize(fx: Fixture, ctx: PricingContext): Map<string, Orderable[]> {
  const out = new Map<string, Orderable[]>();
  for (const o of orderables(fx, ctx)) {
    if (o.item.kind !== 'PIZZA') continue;
    const list = out.get(o.variant.sizeKey) ?? [];
    list.push(o);
    out.set(o.variant.sizeKey, list);
  }
  return out;
}

/** The modifiers an item may carry (union of its groups), active and available. */
export function allowedModifiers(fx: Fixture, item: MenuItem): MenuModifier[] {
  const seen = new Map<string, MenuModifier>();
  for (const g of fx.index.groupsForItem(item)) {
    for (const m of selectable(g, fx.index)) seen.set(m.id, m);
  }
  return [...seen.values()];
}

// ---- modifier selections ----------------------------------------------------------

interface Scope {
  /** Toppings already on the item (specialty recipe; union of both recipes for a whole half-and-half). */
  included: ReadonlySet<string>;
  /** Inside a half: only portionable toppings, no explicit portion, no required-group rule. */
  half: boolean;
  /** The whole of a split pizza under MAX_SECTION: swaps go in a section (audit A1-02). */
  noSubstitute?: boolean;
}

function all<T>(arbs: readonly fc.Arbitrary<T>[]): fc.Arbitrary<T[]> {
  return arbs.length === 0 ? fc.constant([]) : fc.tuple(...arbs);
}

function arbSelection(
  m: MenuModifier,
  group: MenuModifierGroup,
  scope: Scope,
  index: MenuIndex,
): fc.Arbitrary<CartModifier> {
  const policies = index.menu.policies;
  const actions: ModifierAction[] = ['ADD', 'LIGHT', 'ON_SIDE'];
  if (m.allowsExtra) actions.push('EXTRA', 'DOUBLE');
  const replaceable = scope.included.has(m.id)
    ? []
    : [...scope.included].filter((oldId) => {
        const old = index.modifiers.get(oldId);
        if (old === undefined) return false;
        return (
          policies.substitutionHigherTier !== 'NOT_ALLOWED' ||
          tierRank(m.tier) <= tierRank(old.tier)
        );
      });
  if (replaceable.length > 0 && scope.noSubstitute !== true) actions.push('SUBSTITUTE');
  const portionable = !scope.half && group.portionable && m.allowsPortions;
  const portions: Portion[] = portionable ? ['WHOLE', ...policies.portionModes] : ['WHOLE'];

  return fc
    .tuple(
      fc.constantFrom(...actions),
      fc.constantFrom(...portions),
      fc.integer({ min: 1, max: 3 }),
      replaceable.length > 0 ? fc.constantFrom(...replaceable) : fc.constant(undefined),
    )
    .map(([action, portion, quantity, replaces]) => {
      const sel: CartModifier = {
        modifierId: m.id,
        action,
        portion: action === 'SUBSTITUTE' ? 'WHOLE' : portion,
        quantity,
      };
      if (action === 'SUBSTITUTE' && replaces !== undefined) sel.replacesModifierId = replaces;
      return sel;
    });
}

/** Valid selections for one group of one scope: distinct adds within min/max, then optional removals. */
function arbGroupSelections(
  group: MenuModifierGroup,
  scope: Scope,
  index: MenuIndex,
): fc.Arbitrary<CartModifier[]> {
  let candidates = selectable(group, index);
  if (scope.half) candidates = group.portionable ? candidates.filter((m) => m.allowsPortions) : [];
  if (candidates.length === 0) return fc.constant([]);

  const defaultsSatisfy = group.defaultModifierIds.length >= group.minSelect;
  const minPick = scope.half || defaultsSatisfy ? 0 : group.minSelect;
  const maxPick = Math.min(candidates.length, group.maxSelect ?? 4);
  if (minPick > maxPick) return fc.constant([]);

  return fc.subarray(candidates, { minLength: minPick, maxLength: maxPick }).chain((picks) => {
    const adds = all(picks.map((m) => arbSelection(m, group, scope, index)));
    // REMOVE is only valid for a group default or a recipe topping, and must not
    // empty a required group (the engine counts explicit adds first, then defaults).
    const removable =
      picks.length >= group.minSelect
        ? candidates.filter(
            (m) =>
              (group.defaultModifierIds.includes(m.id) || scope.included.has(m.id)) &&
              !picks.some((p) => p.id === m.id),
          )
        : [];
    const removes =
      removable.length === 0
        ? fc.constant<MenuModifier[]>([])
        : fc.subarray(removable, { maxLength: Math.min(removable.length, 2) });
    return fc.tuple(adds, removes).map(([a, r]) => [
      ...a,
      ...r.map((m): CartModifier => ({
        modifierId: m.id,
        action: 'REMOVE',
        portion: 'WHOLE',
        quantity: 1,
      })),
    ]);
  });
}

function arbLineModifiers(
  item: MenuItem,
  scope: Scope,
  index: MenuIndex,
): fc.Arbitrary<CartModifier[]> {
  const groups = index.groupsForItem(item).filter((g) => !scope.half || g.portionable);
  return all(groups.map((g) => arbGroupSelections(g, scope, index))).map((lists) => lists.flat());
}

// ---- lines and carts -------------------------------------------------------------

type UnkeyedLine = Omit<CartLine, 'lineId'>;

const arbQuantity = fc.integer({ min: 1, max: 5 });

function arbPlainLine(o: Orderable, index: MenuIndex): fc.Arbitrary<UnkeyedLine> {
  const scope: Scope = { included: recipeOf(o.item), half: false };
  return fc
    .tuple(arbQuantity, arbLineModifiers(o.item, scope, index))
    .map(([quantity, modifiers]) => ({
      itemId: o.item.id,
      variantId: o.variant.id,
      quantity,
      modifiers,
    }));
}

function arbHalfAndHalfLine(
  pizzas: readonly Orderable[],
  index: MenuIndex,
): fc.Arbitrary<UnkeyedLine> {
  return fc.tuple(fc.constantFrom(...pizzas), fc.constantFrom(...pizzas)).chain(([left, right]) => {
    const whole: Scope = {
      included: new Set([...recipeOf(left.item), ...recipeOf(right.item)]),
      half: false,
      noSubstitute: index.menu.policies.splitPricing === 'MAX_SECTION',
    };
    // R-19: a topping the whole pizza already has is not picked again in a section.
    const notOnWhole = (whole: CartModifier[], part: CartModifier[]): CartModifier[] =>
      part.filter((m) => !whole.some((w) => w.modifierId === m.modifierId));
    const halfScope = (o: Orderable): Scope => ({ included: recipeOf(o.item), half: true });
    return fc
      .tuple(
        arbQuantity,
        arbLineModifiers(left.item, whole, index),
        arbLineModifiers(left.item, halfScope(left), index),
        arbLineModifiers(right.item, halfScope(right), index),
      )
      .map(([quantity, modifiers, leftMods, rightMods]) => ({
        itemId: left.item.id,
        variantId: left.variant.id,
        quantity,
        modifiers,
        sections: {
          style: 'HALVES' as const,
          parts: [
            {
              portion: 'LEFT' as const,
              itemId: left.item.id,
              modifiers: notOnWhole(modifiers, leftMods),
            },
            {
              portion: 'RIGHT' as const,
              itemId: right.item.id,
              modifiers: notOnWhole(modifiers, rightMods),
            },
          ],
        },
      }));
  });
}

export interface LineOptions {
  /** Generate half-and-half pizzas too (default true). */
  halves?: boolean;
}

/** One valid cart line (without a lineId; `arbCart` assigns `l1`, `l2`, …). */
export function arbLine(
  fx: Fixture,
  ctx: PricingContext,
  opts: LineOptions = {},
): fc.Arbitrary<UnkeyedLine> {
  const items = orderables(fx, ctx);
  if (items.length === 0) throw new Error(`${fx.name}: nothing is orderable on ${ctx.channel}`);
  const plain = fc.constantFrom(...items).chain((o) => arbPlainLine(o, fx.index));
  const sizes = [...pizzasBySize(fx, ctx).values()];
  if (opts.halves === false || sizes.length === 0) return plain;
  const half = fc.constantFrom(...sizes).chain((pizzas) => arbHalfAndHalfLine(pizzas, fx.index));
  return fc.oneof({ arbitrary: plain, weight: 3 }, { arbitrary: half, weight: 1 });
}

export function withLineIds(lines: readonly UnkeyedLine[], prefix = 'l'): CartLine[] {
  return lines.map((l, i) => ({ ...l, lineId: `${prefix}${i + 1}` }));
}

export interface CartOptions extends LineOptions {
  minLines?: number;
  maxLines?: number;
  /** Add a coupon code the cart qualifies for, when one exists (default true). */
  coupons?: boolean;
  /** Add a manual discount sometimes (default true). */
  manualDiscount?: boolean;
}

export const arbManualDiscount: fc.Arbitrary<NonNullable<Cart['manualDiscount']>> = fc.oneof(
  fc
    .integer({ min: 1, max: 10_000 })
    .map((bps) => ({ kind: 'PERCENT' as const, bps, reason: 'property test' })),
  fc
    .integer({ min: 1, max: 10_000 })
    .map((amount) => ({ kind: 'AMOUNT' as const, cents: amount, reason: 'property test' })),
);

/** A valid cart against `fx.menu` in `ctx`. */
export function arbCart(
  fx: Fixture,
  ctx: PricingContext,
  opts: CartOptions = {},
): fc.Arbitrary<Cart> {
  const lines = fc
    .array(arbLine(fx, ctx, opts), { minLength: opts.minLines ?? 1, maxLength: opts.maxLines ?? 6 })
    .map((ls) => withLineIds(ls));
  return lines.chain((ls) => {
    const codes = opts.coupons === false ? [] : eligibleCouponCodes(fx, ls, ctx);
    const couponCodes =
      codes.length === 0
        ? fc.constant<string[]>([])
        : fc
            .option(fc.constantFrom(...codes), { nil: undefined })
            .map((code) => (code === undefined ? [] : [code]));
    const manual =
      opts.manualDiscount === false
        ? fc.constant(undefined)
        : fc.option(arbManualDiscount, { nil: undefined });
    return fc.tuple(couponCodes, manual).map(([couponCodes, manualDiscount]) => {
      const cart: Cart = { lines: ls, couponCodes, declinedComplimentary: [] };
      if (manualDiscount !== undefined) cart.manualDiscount = manualDiscount;
      return cart;
    });
  });
}

// ---- coupon eligibility (conservative) ----------------------------------------------

/**
 * Lowest price the base of a variant can take at any time (the variant price,
 * or the cheapest price-rule override for it).
 */
function minBaseCents(fx: Fixture, itemId: string, variantId: string): number {
  let base = fx.index.variants.get(itemId)?.get(variantId)?.priceCents ?? 0;
  for (const rule of fx.menu.priceRules) {
    if (!rule.active) continue;
    for (const o of rule.overrides) {
      if (o.itemId === itemId && o.variantId === variantId) base = Math.min(base, o.priceCents);
    }
  }
  return base;
}

function countRemovals(line: CartLine): number {
  const mods = [...line.modifiers, ...(line.sections?.parts.flatMap((p) => p.modifiers) ?? [])];
  return mods.filter((m) => m.action === 'REMOVE').length;
}

/**
 * A lower bound on what one unit of this line will cost, without pricing it:
 * the (lowest possible) base minus any removal credits. Every other component
 * is non-negative, so the real unit price is at least this.
 */
export function unitLowerBoundCents(fx: Fixture, line: CartLine): number {
  const policies = fx.menu.policies;
  let base: number;
  if (line.sections === undefined) {
    base = minBaseCents(fx, line.itemId, line.variantId);
  } else {
    const size = fx.index.variants.get(line.itemId)?.get(line.variantId)?.sizeKey;
    const sideBase = (itemId: string): number => {
      const v = fx.index.items.get(itemId)?.variants.find((x) => x.sizeKey === size);
      return v === undefined ? 0 : minBaseCents(fx, itemId, v.id);
    };
    const sectionMins = line.sections.parts.map((p) => sideBase(p.itemId));
    if (policies.splitPricing === 'SUM_OF_HALVES') {
      const { numerator, denominator } = policies.halfPortionFactor;
      const total = sectionMins.reduce((s, v) => s + v, 0);
      base = Math.max(0, Math.floor((total * numerator) / denominator) - 1);
    } else if (policies.splitPricing === 'MAX_SECTION' || policies.splitPricing === 'HIGHER_HALF') {
      // Every section base is at least its minimum, and the maximum is monotone.
      base = Math.max(...sectionMins);
    } else {
      base = Math.min(...sectionMins);
    }
  }
  return Math.max(0, base - countRemovals(line) * policies.removalCreditCents);
}

interface LineFacts {
  line: CartLine;
  item: MenuItem;
  sizeKey: string;
  unitLowerBound: number;
}

function lineFacts(fx: Fixture, line: CartLine): LineFacts | undefined {
  const item = fx.index.items.get(line.itemId);
  const variant = fx.index.variants.get(line.itemId)?.get(line.variantId);
  if (item === undefined || variant === undefined) return undefined;
  return { line, item, sizeKey: variant.sizeKey, unitLowerBound: unitLowerBoundCents(fx, line) };
}

function selectorMatches(sel: ItemSelector, f: LineFacts, emptyMatchesAll: boolean): boolean {
  const hasItems = sel.itemIds.length > 0 || sel.categoryIds.length > 0;
  const hasSizes = sel.sizeKeys.length > 0;
  if (!hasItems && !hasSizes) return emptyMatchesAll;
  const itemOk =
    !hasItems || sel.itemIds.includes(f.item.id) || sel.categoryIds.includes(f.item.categoryId);
  const sizeOk = !hasSizes || sel.sizeKeys.includes(f.sizeKey);
  return itemOk && sizeOk;
}

/**
 * Coupon codes this cart certainly qualifies for in `ctx`, judged from lower
 * bounds only (so the list may be shorter than what the engine would accept,
 * never longer). Time windows are read with the engine's calendar helpers.
 */
export function eligibleCouponCodes(
  fx: Fixture,
  lines: readonly CartLine[],
  ctx: PricingContext,
): string[] {
  const policies = fx.menu.policies;
  const local = localParts(ctx.at, ctx.timeZone);
  const facts = lines.map((l) => lineFacts(fx, l)).filter((f): f is LineFacts => f !== undefined);
  const gross = facts.reduce((s, f) => s + f.unitLowerBound * f.line.quantity, 0);

  const active = (c: MenuCoupon): boolean =>
    c.active &&
    (c.channels === undefined || c.channels.includes(ctx.channel)) &&
    (c.fulfillmentTypes === undefined || c.fulfillmentTypes.includes(ctx.fulfillmentType)) &&
    inDailyWindow(local, c.days, c.startTime, c.endTime) &&
    inDateRange(local.date, c.startDate, c.endDate) &&
    (!c.firstOrderOnly || ctx.isFirstOrder);
  const eligible = (c: MenuCoupon): LineFacts[] =>
    facts.filter(
      (f) =>
        f.unitLowerBound > 0 &&
        f.line.combo === undefined &&
        selectorMatches(c.appliesTo, f, true) &&
        !selectorMatches(c.excludes, f, false),
    );

  // Lines an automatic deal may already discount (over-approximated: minSubtotal ignored).
  const autoTouched = new Set<string>();
  if (policies.couponStacking !== 'NONE') {
    for (const c of fx.menu.coupons) {
      if (!c.automatic || !active(c) || c.type === 'FREE_DELIVERY') continue;
      for (const f of eligible(c)) autoTouched.add(f.line.lineId ?? '');
    }
  }

  const codes: string[] = [];
  for (const c of fx.menu.coupons) {
    if (c.automatic || !active(c) || gross < c.minSubtotalCents) continue;
    // Under ANY the code also sees auto-discounted lines at a reduced taxable we
    // cannot bound cheaply; offer no code at all in that case.
    if (policies.couponStacking === 'ANY' && autoTouched.size > 0) continue;
    const usable = eligible(c).filter((f) => !autoTouched.has(f.line.lineId ?? ''));
    const units = usable.reduce((s, f) => s + f.line.quantity, 0);
    let ok = false;
    switch (c.type) {
      case 'FREE_DELIVERY':
        ok = true;
        break;
      case 'PERCENT':
        ok = usable.some((f) => f.unitLowerBound * f.line.quantity * (c.percentBps ?? 0) >= 10_000);
        break;
      case 'FIXED':
        ok = usable.length > 0 && (c.amountCents ?? 0) > 0;
        break;
      case 'BOGO': {
        const b = c.bogo;
        ok =
          b !== undefined &&
          units >= b.buy + b.get &&
          usable.every((f) => f.unitLowerBound * b.discountBps >= 10_000);
        break;
      }
      case 'FREE_ITEM':
        ok = usable.some((f) => f.item.id === c.freeItemId);
        break;
      case 'FIXED_PRICE_SET':
        // Whether a set saves anything depends on exact prices; not generated.
        ok = false;
        break;
    }
    if (ok) codes.push(c.code);
  }
  return codes;
}

// ---- mutations ----------------------------------------------------------------------

export type MutationKind =
  | 'ITEM_UNKNOWN'
  | 'VARIANT_UNKNOWN'
  | 'MODIFIER_NOT_ALLOWED'
  | 'PORTION_NOT_OFFERED'
  | 'PORTION_ON_WHOLE_ONLY_MODIFIER'
  | 'PORTION_INSIDE_HALF'
  | 'EXTRA_NOT_ALLOWED'
  | 'COUPON_UNKNOWN';

export const MUTATION_CODES: Record<MutationKind, PricingErrorCode> = {
  ITEM_UNKNOWN: 'ITEM_UNKNOWN',
  VARIANT_UNKNOWN: 'VARIANT_UNKNOWN',
  MODIFIER_NOT_ALLOWED: 'MODIFIER_NOT_ALLOWED',
  PORTION_NOT_OFFERED: 'INVALID_PORTION',
  PORTION_ON_WHOLE_ONLY_MODIFIER: 'INVALID_PORTION',
  PORTION_INSIDE_HALF: 'INVALID_PORTION',
  EXTRA_NOT_ALLOWED: 'INVALID_ACTION',
  COUPON_UNKNOWN: 'COUPON_UNKNOWN',
};

export interface MutatedCart {
  kind: MutationKind;
  expectedCode: PricingErrorCode;
  /** Where the error must point: `lines.<i>` or `couponCodes.0`. */
  expectedPathPrefix: string;
  cart: Cart;
}

const ALL_PORTIONS: Portion[] = [
  'WHOLE',
  'LEFT',
  'RIGHT',
  'Q1',
  'Q2',
  'Q3',
  'Q4',
  'T1',
  'T2',
  'T3',
];
const UNKNOWN_ID = 'zz_not_on_the_menu';

const selection = (modifierId: string, action: ModifierAction, portion: Portion): CartModifier => ({
  modifierId,
  action,
  portion,
  quantity: 1,
});

function replaceLine(cart: Cart, i: number, line: CartLine): Cart {
  return { ...cart, lines: cart.lines.map((l, j) => (j === i ? line : l)) };
}

/** The mutations that can be applied to line `i` of a valid cart, each as an arbitrary of mutated carts. */
function mutationsForLine(fx: Fixture, cart: Cart, i: number): fc.Arbitrary<MutatedCart>[] {
  const line = cart.lines[i];
  const item = line === undefined ? undefined : fx.index.items.get(line.itemId);
  if (line === undefined || item === undefined) return [];
  const policies = fx.menu.policies;
  const prefix = `lines.${i}`;
  const make = (kind: MutationKind, mutated: CartLine): MutatedCart => ({
    kind,
    expectedCode: MUTATION_CODES[kind],
    expectedPathPrefix: prefix,
    cart: replaceLine(cart, i, mutated),
  });
  const out: fc.Arbitrary<MutatedCart>[] = [];

  out.push(fc.constant(make('ITEM_UNKNOWN', { ...line, itemId: UNKNOWN_ID })));
  out.push(fc.constant(make('VARIANT_UNKNOWN', { ...line, variantId: UNKNOWN_ID })));

  const allowed = allowedModifiers(fx, item);
  const allowedIds = new Set(allowed.map((m) => m.id));
  const foreign = fx.menu.modifiers.filter((m) => m.active && m.available && !allowedIds.has(m.id));
  if (foreign.length > 0) {
    out.push(
      fc.constantFrom(...foreign).map((m) =>
        make('MODIFIER_NOT_ALLOWED', {
          ...line,
          modifiers: [...line.modifiers, selection(m.id, 'ADD', 'WHOLE')],
        }),
      ),
    );
  }

  const notOffered = ALL_PORTIONS.filter(
    (p) => p !== 'WHOLE' && !policies.portionModes.includes(p),
  );
  if (notOffered.length > 0 && allowed.length > 0) {
    out.push(
      fc.tuple(fc.constantFrom(...allowed), fc.constantFrom(...notOffered)).map(([m, p]) =>
        make('PORTION_NOT_OFFERED', {
          ...line,
          modifiers: [...line.modifiers, selection(m.id, 'ADD', p)],
        }),
      ),
    );
  }

  const offered = policies.portionModes.filter((p) => p !== 'WHOLE');
  const wholeOnly = fx.index
    .groupsForItem(item)
    .flatMap((g) => selectable(g, fx.index).filter((m) => !g.portionable || !m.allowsPortions));
  if (offered.length > 0 && wholeOnly.length > 0) {
    out.push(
      fc.tuple(fc.constantFrom(...wholeOnly), fc.constantFrom(...offered)).map(([m, p]) =>
        make('PORTION_ON_WHOLE_ONLY_MODIFIER', {
          ...line,
          modifiers: [...line.modifiers, selection(m.id, 'ADD', p)],
        }),
      ),
    );
  }

  const firstPart = line.sections?.parts[0];
  if (line.sections !== undefined && firstPart !== undefined) {
    const sections = line.sections;
    const leftItem = fx.index.items.get(firstPart.itemId);
    const toppings =
      leftItem === undefined
        ? []
        : fx.index
            .groupsForItem(leftItem)
            .filter((g) => g.portionable)
            .flatMap((g) => selectable(g, fx.index).filter((m) => m.allowsPortions));
    if (toppings.length > 0) {
      out.push(
        fc
          .tuple(
            fc.constantFrom(...toppings),
            fc.constantFrom(...ALL_PORTIONS.filter((p) => p !== 'WHOLE')),
          )
          .map(([m, p]) =>
            make('PORTION_INSIDE_HALF', {
              ...line,
              sections: {
                ...sections,
                parts: sections.parts.map((part, k) =>
                  k === 0
                    ? { ...part, modifiers: [...part.modifiers, selection(m.id, 'ADD', p)] }
                    : part,
                ),
              },
            }),
          ),
      );
    }
  }

  const noExtra = allowed.filter((m) => !m.allowsExtra);
  if (noExtra.length > 0) {
    out.push(
      fc
        .tuple(fc.constantFrom(...noExtra), fc.constantFrom('EXTRA' as const, 'DOUBLE' as const))
        .map(([m, action]) =>
          make('EXTRA_NOT_ALLOWED', {
            ...line,
            modifiers: [...line.modifiers, selection(m.id, action, 'WHOLE')],
          }),
        ),
    );
  }

  return out;
}

/** A valid cart with exactly one rule broken, and the error the engine must report for it. */
export function arbMutatedCart(fx: Fixture, ctx: PricingContext): fc.Arbitrary<MutatedCart> {
  return arbCart(fx, ctx, { coupons: false, manualDiscount: false }).chain((cart) =>
    fc.integer({ min: 0, max: cart.lines.length - 1 }).chain((i) => {
      const options = mutationsForLine(fx, cart, i);
      options.push(
        fc.constant<MutatedCart>({
          kind: 'COUPON_UNKNOWN',
          expectedCode: 'COUPON_UNKNOWN',
          expectedPathPrefix: 'couponCodes.0',
          cart: { ...cart, couponCodes: ['ZZNOPE'] },
        }),
      );
      return fc.oneof(...options);
    }),
  );
}

// ---- result helpers -------------------------------------------------------------------

export function sumBy<T>(xs: readonly T[], f: (x: T) => number): number {
  return xs.reduce((s, x) => s + f(x), 0);
}

/** Asserts `ok` and narrows; the failure message carries the errors so a shrunk counterexample is readable. */
export function expectOk(r: QuoteResult): QuoteOk {
  if (!r.ok) {
    throw new Error(
      `expected ok:true, got errors: ${r.errors.map((e) => `${e.code}@${e.path ?? '?'}: ${e.message}`).join(' | ')}`,
    );
  }
  return r;
}

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface OrderIndependentView {
  lines: PricedLine[];
  adjustments: Adjustment[];
  fees: Fee[];
  taxes: TaxLine[];
  subtotalCents: number;
  discountCents: number;
  feeCents: number;
  taxCents: number;
  totalCents: number;
  explanation: string[];
  warnings: string[];
  suggestedComboIds: string[];
}

/** The parts of a quote that must not depend on the order of lines in the cart. */
export function orderIndependentView(q: QuoteOk): OrderIndependentView {
  return {
    lines: [...q.lines].sort((a, b) => byString(a.lineId, b.lineId)),
    adjustments: q.adjustments
      .map((a) => ({ ...a, lineIds: [...a.lineIds].sort(byString) }))
      .sort((a, b) => byString(a.id, b.id)),
    fees: q.fees,
    taxes: q.taxes,
    subtotalCents: q.subtotalCents,
    discountCents: q.discountCents,
    feeCents: q.feeCents,
    taxCents: q.taxCents,
    totalCents: q.totalCents,
    explanation: [...q.explanation].sort(byString),
    warnings: [...q.warnings].sort(byString),
    suggestedComboIds: q.suggestions.map((s) => s.comboId).sort(byString),
  };
}

/** A fresh permutation of `xs` (same length). */
export function arbPermutation<T>(xs: readonly T[]): fc.Arbitrary<T[]> {
  return fc.shuffledSubarray([...xs], { minLength: xs.length, maxLength: xs.length });
}

export function deepClone<T>(x: T): T {
  return structuredClone(x);
}
