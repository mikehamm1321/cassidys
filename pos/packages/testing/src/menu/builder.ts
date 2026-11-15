import { MenuDocumentSchema, type MenuDocument, type MenuDocumentInput } from '@cassidys/contracts';

/**
 * A small, typed builder for tests that want a tiny menu instead of the full
 * placeholder fixture. Every method is chainable; `build()` parses the result
 * with `MenuDocumentSchema`, so an invalid construction throws right away.
 *
 * Prices are integer cents and are test data, not Cassidy's prices.
 */

// Sub-schema *input* types, derived from the document so this package needs
// no direct dependency on zod.
type TaxCategoryInput = MenuDocumentInput['taxCategories'][number];
type CategoryInput = MenuDocumentInput['categories'][number];
type ItemInput = MenuDocumentInput['items'][number];
type VariantInput = ItemInput['variants'][number];
type ModifierGroupInput = MenuDocumentInput['modifierGroups'][number];
type ModifierInput = MenuDocumentInput['modifiers'][number];
type ComboInput = NonNullable<MenuDocumentInput['combos']>[number];
type ComboSlotInput = ComboInput['slots'][number];
type CouponInput = NonNullable<MenuDocumentInput['coupons']>[number];
type PriceRuleInput = NonNullable<MenuDocumentInput['priceRules']>[number];
type HoursInput = NonNullable<MenuDocumentInput['hours']>;
type LastOrderInput = NonNullable<MenuDocumentInput['lastOrder']>;
type DeliveryInput = NonNullable<MenuDocumentInput['delivery']>;
type ZoneInput = NonNullable<DeliveryInput['zones']>[number];
type PoliciesInput = NonNullable<MenuDocumentInput['policies']>;
type Tier = NonNullable<ModifierInput['tier']>;

/** `{ sizeKey: cents }`; a bare number means one `regular` variant. */
export type PricesBySize = Record<string, number>;

export interface CategoryOptions {
  sortOrder?: number;
  kitchenStation?: string;
  active?: boolean;
}

export interface PizzaOptions {
  /** Defaults to `pizza`. */
  categoryId?: string;
  /** Defaults to the first tax category declared on the builder. */
  taxCategoryId?: string;
  name?: string;
  description?: string;
  prices: PricesBySize;
  /** Modifier group ids attached to the item. */
  groups?: string[];
  /** Included toppings (makes this a specialty pizza). */
  recipe?: string[];
  available?: boolean;
  active?: boolean;
}

export interface ItemOptions {
  categoryId: string;
  /** Defaults to the first tax category declared on the builder. */
  taxCategoryId?: string;
  name?: string;
  description?: string;
  /** `{ sizeKey: cents }`, or a bare number for one `regular` variant. */
  prices: PricesBySize | number;
  groups?: string[];
  /** Defaults to `STANDARD`. */
  kind?: ItemInput['kind'];
  available?: boolean;
  active?: boolean;
}

export interface GroupOptions {
  name?: string;
  min?: number;
  /** `null` = no maximum (the default). */
  max?: number | null;
  default?: string | string[];
  portionable?: boolean;
  sortOrder?: number;
}

export interface ToppingOptions {
  name?: string;
  tier?: Tier;
  printLabel?: string;
  allowsExtra?: boolean;
  allowsPortions?: boolean;
  countsAsTopping?: boolean;
  available?: boolean;
  active?: boolean;
}

export interface ModifierOptions extends ToppingOptions {
  /** `{ sizeKey: cents }` or a flat price for every size. Omitted = free. */
  prices?: PricesBySize | number;
}

export interface ComboOptions {
  name?: string;
  channels?: ComboInput['channels'];
  /** The combo's window (a lunch special: MON to FRI, 11:00 until 16:00). */
  days?: ComboInput['days'];
  startTime?: string;
  endTime?: string;
  autoSuggest?: boolean;
  active?: boolean;
}

/** Everything a coupon takes except its id; `code` defaults to the id in upper case. */
export type CouponSpec = Omit<CouponInput, 'id' | 'code'> & { code?: string };
/** Everything a price rule takes except its id; `name` defaults to the id. */
export type PriceRuleSpec = Omit<PriceRuleInput, 'id' | 'name'> & { name?: string };

export interface ZoneOptions {
  name?: string;
  minimumSubtotalCents?: number;
  shape?: ZoneInput['shape'];
  active?: boolean;
}

/** Thrown by `build()` for references the builder can explain better than the schema. */
export class MenuBuilderError extends Error {
  override readonly name = 'MenuBuilderError';
}

function humanize(id: string): string {
  return id
    .split('_')
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function variantsOf(prices: PricesBySize | number): VariantInput[] {
  if (typeof prices === 'number') {
    return [{ id: 'regular', sizeKey: 'regular', name: 'Regular', priceCents: prices }];
  }
  return Object.entries(prices).map(([sizeKey, priceCents], i) => ({
    id: sizeKey,
    sizeKey,
    name: humanize(sizeKey),
    priceCents,
    sortOrder: i + 1,
  }));
}

function applyPrices(m: ModifierInput, prices: PricesBySize | number | undefined): void {
  if (prices === undefined) return;
  if (typeof prices === 'number') m.defaultPriceCents = prices;
  else m.pricesBySize = { ...prices };
}

function applyCommonModifierOptions(m: ModifierInput, opts: ToppingOptions): void {
  if (opts.name !== undefined) m.name = opts.name;
  if (opts.tier !== undefined) m.tier = opts.tier;
  if (opts.printLabel !== undefined) m.printLabel = opts.printLabel;
  if (opts.allowsExtra !== undefined) m.allowsExtra = opts.allowsExtra;
  if (opts.allowsPortions !== undefined) m.allowsPortions = opts.allowsPortions;
  if (opts.countsAsTopping !== undefined) m.countsAsTopping = opts.countsAsTopping;
  if (opts.available !== undefined) m.available = opts.available;
  if (opts.active !== undefined) m.active = opts.active;
}

export class MenuBuilder {
  private readonly taxCategories: TaxCategoryInput[] = [];
  private readonly categories: CategoryInput[] = [];
  private readonly items: ItemInput[] = [];
  private readonly modifierGroups: ModifierGroupInput[] = [];
  private readonly modifiers: ModifierInput[] = [];
  private readonly combos: ComboInput[] = [];
  private readonly coupons: CouponInput[] = [];
  private readonly priceRules: PriceRuleInput[] = [];
  private readonly zones: ZoneInput[] = [];
  private hoursValue: HoursInput = {};
  private lastOrderValue: LastOrderInput = {};
  private feeTaxable = false;
  private policiesValue: PoliciesInput = {};
  private statusValue: MenuDocumentInput['status'] = 'placeholder';

  constructor(private readonly locationId: string) {}

  status(status: MenuDocumentInput['status']): this {
    this.statusValue = status;
    return this;
  }

  taxCategory(id: string, rateBps: number, name = humanize(id)): this {
    this.taxCategories.push({ id, name, rateBps });
    return this;
  }

  category(id: string, name = humanize(id), opts: CategoryOptions = {}): this {
    const c: CategoryInput = { id, name, sortOrder: opts.sortOrder ?? this.categories.length + 1 };
    if (opts.kitchenStation !== undefined) c.kitchenStation = opts.kitchenStation;
    if (opts.active !== undefined) c.active = opts.active;
    this.categories.push(c);
    return this;
  }

  pizza(id: string, opts: PizzaOptions): this {
    const item: ItemInput = {
      id,
      categoryId: opts.categoryId ?? 'pizza',
      name: opts.name ?? humanize(id),
      kind: 'PIZZA',
      taxCategoryId: this.resolveTaxCategory(id, opts.taxCategoryId),
      variants: variantsOf(opts.prices),
      modifierGroupIds: opts.groups ?? [],
      sortOrder: this.items.length + 1,
    };
    if (opts.description !== undefined) item.description = opts.description;
    if (opts.recipe !== undefined) item.recipe = { includedModifierIds: [...opts.recipe] };
    if (opts.available !== undefined) item.available = opts.available;
    if (opts.active !== undefined) item.active = opts.active;
    this.items.push(item);
    return this;
  }

  item(id: string, opts: ItemOptions): this {
    const item: ItemInput = {
      id,
      categoryId: opts.categoryId,
      name: opts.name ?? humanize(id),
      kind: opts.kind ?? 'STANDARD',
      taxCategoryId: this.resolveTaxCategory(id, opts.taxCategoryId),
      variants: variantsOf(opts.prices),
      modifierGroupIds: opts.groups ?? [],
      sortOrder: this.items.length + 1,
    };
    if (opts.description !== undefined) item.description = opts.description;
    if (opts.available !== undefined) item.available = opts.available;
    if (opts.active !== undefined) item.active = opts.active;
    this.items.push(item);
    return this;
  }

  /** A portionable, optional, unlimited group (the pizza toppings group). */
  toppingGroup(id: string, modifierIds: string[], opts: GroupOptions = {}): this {
    return this.group(id, modifierIds, { min: 0, max: null, portionable: true, ...opts });
  }

  group(id: string, modifierIds: string[], opts: GroupOptions = {}): this {
    const g: ModifierGroupInput = {
      id,
      name: opts.name ?? humanize(id),
      minSelect: opts.min ?? 0,
      maxSelect: opts.max === undefined ? null : opts.max,
      modifierIds: [...modifierIds],
      portionable: opts.portionable ?? false,
      sortOrder: opts.sortOrder ?? this.modifierGroups.length + 1,
    };
    if (opts.default !== undefined) {
      g.defaultModifierIds = Array.isArray(opts.default) ? [...opts.default] : [opts.default];
    }
    this.modifierGroups.push(g);
    return this;
  }

  /** A pizza topping: portionable, counts as a topping, tier A unless told otherwise. */
  topping(id: string, prices: PricesBySize | number, opts: ToppingOptions = {}): this {
    const m: ModifierInput = {
      id,
      name: humanize(id),
      allowsPortions: true,
      allowsExtra: true,
      countsAsTopping: true,
      tier: 'A',
    };
    applyPrices(m, prices);
    applyCommonModifierOptions(m, opts);
    this.modifiers.push(m);
    return this;
  }

  /** A plain choice (crust, sauce, wing sauce…): not portionable, not a topping, free unless priced. */
  modifier(id: string, opts: ModifierOptions = {}): this {
    const m: ModifierInput = {
      id,
      name: humanize(id),
      allowsPortions: false,
      allowsExtra: false,
      countsAsTopping: false,
    };
    applyPrices(m, opts.prices);
    applyCommonModifierOptions(m, opts);
    this.modifiers.push(m);
    return this;
  }

  combo(id: string, priceCents: number, slots: ComboSlotInput[], opts: ComboOptions = {}): this {
    const c: ComboInput = { id, name: opts.name ?? humanize(id), priceCents, slots: [...slots] };
    if (opts.channels !== undefined) c.channels = opts.channels;
    if (opts.days !== undefined) c.days = [...opts.days];
    if (opts.startTime !== undefined) c.startTime = opts.startTime;
    if (opts.endTime !== undefined) c.endTime = opts.endTime;
    if (opts.autoSuggest !== undefined) c.autoSuggest = opts.autoSuggest;
    if (opts.active !== undefined) c.active = opts.active;
    this.combos.push(c);
    return this;
  }

  coupon(id: string, spec: CouponSpec): this {
    const { code, ...rest } = spec;
    this.coupons.push({ id, code: code ?? id.toUpperCase(), ...rest });
    return this;
  }

  priceRule(id: string, spec: PriceRuleSpec): this {
    const { name, ...rest } = spec;
    this.priceRules.push({ id, name: name ?? humanize(id), ...rest });
    return this;
  }

  zone(id: string, feeCents: number, opts: ZoneOptions = {}): this {
    const z: ZoneInput = { id, name: opts.name ?? humanize(id), feeCents };
    if (opts.minimumSubtotalCents !== undefined) z.minimumSubtotalCents = opts.minimumSubtotalCents;
    if (opts.shape !== undefined) z.shape = opts.shape;
    if (opts.active !== undefined) z.active = opts.active;
    this.zones.push(z);
    return this;
  }

  deliveryFeeTaxable(taxable: boolean): this {
    this.feeTaxable = taxable;
    return this;
  }

  /** Merges into the policies set so far; anything not set keeps the schema default. */
  policies(partial: Partial<PoliciesInput>): this {
    this.policiesValue = { ...this.policiesValue, ...partial };
    return this;
  }

  /** Replaces the hours. */
  hours(hours: HoursInput): this {
    this.hoursValue = { ...hours };
    return this;
  }

  /** Replaces the last-order times (online and phone agent only; the counter is never refused). */
  lastOrder(lastOrder: LastOrderInput): this {
    this.lastOrderValue = { ...lastOrder };
    return this;
  }

  /** The document as schema input (defaults not applied). A fresh copy each call. */
  buildInput(): MenuDocumentInput {
    this.checkReferences();
    return structuredClone({
      schemaVersion: 1,
      locationId: this.locationId,
      currency: 'USD',
      status: this.statusValue,
      taxCategories: this.taxCategories,
      categories: this.categories,
      items: this.items,
      modifierGroups: this.modifierGroups,
      modifiers: this.modifiers,
      combos: this.combos,
      coupons: this.coupons,
      priceRules: this.priceRules,
      hours: this.hoursValue,
      lastOrder: this.lastOrderValue,
      delivery: { zones: this.zones, feeTaxable: this.feeTaxable },
      policies: this.policiesValue,
    } satisfies MenuDocumentInput);
  }

  /** The parsed document. Throws (`MenuBuilderError` or a `ZodError`) when the menu is invalid. */
  build(): MenuDocument {
    return MenuDocumentSchema.parse(this.buildInput());
  }

  private resolveTaxCategory(itemId: string, explicit: string | undefined): string {
    if (explicit !== undefined) return explicit;
    const first = this.taxCategories[0];
    if (first === undefined) {
      throw new MenuBuilderError(
        `item "${itemId}" has no tax category: call taxCategory(id, rateBps) before adding items, or pass taxCategoryId`,
      );
    }
    return first.id;
  }

  private checkReferences(): void {
    const taxIds = new Set(this.taxCategories.map((t) => t.id));
    const categoryIds = new Set(this.categories.map((c) => c.id));
    for (const item of this.items) {
      if (!taxIds.has(item.taxCategoryId)) {
        throw new MenuBuilderError(
          `item "${item.id}" references tax category "${item.taxCategoryId}", which was never declared (known: ${[...taxIds].join(', ') || 'none'})`,
        );
      }
      if (!categoryIds.has(item.categoryId)) {
        throw new MenuBuilderError(
          `item "${item.id}" references category "${item.categoryId}", which was never declared (known: ${[...categoryIds].join(', ') || 'none'})`,
        );
      }
    }
  }
}

/** Start a tiny menu for a test. */
export function menuBuilder(locationId = 'loc_test'): MenuBuilder {
  return new MenuBuilder(locationId);
}
