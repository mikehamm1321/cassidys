import {
  normalizeSpokenName,
  PricingContextSchema,
  type AiClarification,
  type AiClarificationOption,
  type Cart,
  type CartLine,
  type CartModifier,
  type CartSection,
  type FulfillmentType,
  type MenuDocument,
  type MenuItem,
  type MenuModifier,
  type MenuModifierGroup,
  type ModifierAction,
  type Portion,
  type PricingError,
  variantAvailable,
} from '@cassidys/contracts';
import { goesOnParts, optionActions } from './ai-menu';
import { ErrorCollector, similarNames } from './engine/errors';
import { indexMenu, type MenuIndex } from './engine/menu-index';
import { tierRank, validateCart } from './engine/validate';
import { storeMessage, storeStatus } from './store-status';

export type Clarification = AiClarification;
/** When the cart was priced, in the shop's time zone (a closed store says when it opens). */
export interface ClarifyTime {
  at: string;
  timeZone: string;
  /** The order type that was priced (default PICKUP): a delivery limit may be earlier. */
  fulfillmentType?: FulfillmentType;
}

/** Fields of one selection (an option on a line or section). */
const SELECTION_FIELDS = new Set(['modifierId', 'portion', 'action', 'replacesModifierId']);
const EMPTY_CART: Cart = { lines: [], couponCodes: [], declinedComplimentary: [] };
const key = (e: PricingError) => `${e.code}@${e.path ?? ''}#${e.groupId ?? ''}`;

/**
 * A cart with one clarification answered (M7-T04), the way an agent applies it: `replace`
 * puts the option id at `path`; `add` adds it as an option of the line or section at
 * `path`; `keep` keeps it and drops the other listed options there. Pure: returns a copy.
 */
export function applyClarification<C extends Pick<Cart, 'lines'>>(
  cart: C,
  clarification: Pick<Clarification, 'path' | 'fix' | 'options'>,
  optionId: string,
): C {
  const next = structuredClone(cart);
  const steps = (clarification.path ?? '').split('.');
  const at = (path: string[]): Record<string, unknown> | undefined => {
    let node: unknown = next;
    for (const step of path) {
      if (node === null || typeof node !== 'object') return undefined;
      node = (node as Record<string, unknown>)[step];
    }
    return node !== null && typeof node === 'object'
      ? (node as Record<string, unknown>)
      : undefined;
  };
  if (clarification.fix === 'replace') {
    const holder = at(steps.slice(0, -1));
    const field = steps.at(-1);
    if (holder !== undefined && field !== undefined) holder[field] = optionId;
  } else if (clarification.fix === 'add' || clarification.fix === 'keep') {
    const holder = at(steps) as { modifiers?: CartModifier[] } | undefined;
    if (holder !== undefined) {
      const selections = holder.modifiers ?? [];
      if (clarification.fix === 'add')
        holder.modifiers = [
          ...selections,
          { modifierId: optionId, action: 'ADD', portion: 'WHOLE', quantity: 1 },
        ];
      else {
        const drop = new Set(
          clarification.options.map((o) => o.id).filter((id) => id !== optionId),
        );
        holder.modifiers = selections.filter((s) => !drop.has(s.modifierId));
      }
    }
  }
  return next;
}

const CHANNEL = 'AI_PHONE';
const MAX_OPTIONS = 6;
/** Close names offered for something the menu does not know. */
const MAX_GUESSES = 3;

const PORTION_NAMES: Record<Portion, string> = {
  WHOLE: 'the whole pizza',
  LEFT: 'the left half',
  RIGHT: 'the right half',
  T1: 'third 1',
  T2: 'third 2',
  T3: 'third 3',
  Q1: 'quarter 1',
  Q2: 'quarter 2',
  Q3: 'quarter 3',
  Q4: 'quarter 4',
};
const ACTION_NAMES: Partial<Record<ModifierAction, string>> = {
  ADD: 'regular',
  LIGHT: 'light',
  ON_SIDE: 'on the side',
  EXTRA: 'extra',
  DOUBLE: 'double',
  REMOVE: 'none (take it off)',
};

/** How a refused amount reads ("Pan crust can't be ordered extra"). */
const AMOUNT_WORDS: Partial<Record<ModifierAction, string>> = {
  EXTRA: 'extra',
  DOUBLE: 'double',
  LIGHT: 'light',
  ON_SIDE: 'on the side',
  SUBSTITUTE: 'as a swap',
};

/** "a Large", "an Extra Large". */
const a = (name: string) => `${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name}`;
/** The same at the start of a sentence. */
const A = (name: string) => `${/^[aeiou]/i.test(name) ? 'An' : 'A'} ${name}`;

/** "A", "A or B", "A, B or C". */
function either(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} or ${names.at(-1) ?? ''}`;
}

/** Ids in hub messages read as words ("family_deal" → "family deal"). */
function speak(text: string): string {
  const words = text.replace(/\b[a-z0-9]+(?:_[a-z0-9]+)+\b/g, (id) => id.replace(/_/g, ' '));
  return /[.?!]$/.test(words) ? words : `${words}.`;
}

/** Where a pricing error points in the cart (paths from engine/validate.ts and combos.ts). */
interface Place {
  line: CartLine | undefined;
  part: CartSection | undefined;
  selection: CartModifier | undefined;
  field: string | undefined;
}
function locate(cart: Pick<Cart, 'lines'>, path: string | undefined): Place {
  const m =
    /^lines\.(\d+)(?:\.sections\.parts\.(\d+))?(?:\.modifiers\.(\d+))?(?:\.([A-Za-z]+))?/.exec(
      path ?? '',
    );
  const line = m === null ? undefined : cart.lines[Number(m[1])];
  const part = m?.[2] === undefined ? undefined : line?.sections?.parts[Number(m[2])];
  const selections = m?.[2] === undefined ? line?.modifiers : part?.modifiers;
  const selection = m?.[3] === undefined ? undefined : selections?.[Number(m[3])];
  return { line, part, selection, field: m?.[4] };
}

type Named = Pick<MenuItem | MenuModifier, 'id' | 'name' | 'aliases'>;
const option = (e: { id: string; name: string }): AiClarificationOption => ({
  id: e.id,
  name: e.name,
});

/**
 * Entries the caller may have meant by `text` (an id or a spoken name): exact names or
 * aliases first (all of them when several match), else up to three close names or ids.
 */
function nearest<T extends Named>(
  text: string,
  entries: readonly T[],
): { entries: T[]; limit: number } {
  const key = normalizeSpokenName(text.replace(/_/g, ' '));
  const squash = (s: string) => s.replace(/ /g, '');
  const exact = entries.filter((e) =>
    [e.name, ...e.aliases].some((n) => {
      const candidate = normalizeSpokenName(n);
      return candidate === key || squash(candidate) === squash(key);
    }),
  );
  // Every exact match (the caller must pick one); else the closest guesses, best first.
  // The whole ranking is returned: what the hub would refuse is dropped before the limit.
  if (exact.length > 0) return { entries: exact, limit: MAX_OPTIONS };
  const byName = new Map(entries.map((e) => [e.name, e]));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const found = new Map<string, T>();
  for (const name of similarNames(key, byName.keys(), entries.length)) {
    const e = byName.get(name);
    if (e) found.set(e.id, e);
  }
  for (const id of similarNames(text, byId.keys(), entries.length)) {
    const e = byId.get(id);
    if (e) found.set(e.id, e);
  }
  return { entries: [...found.values()], limit: MAX_GUESSES };
}

/**
 * What one error means for the caller, worked out against the menu the agent ordered from.
 * The candidate lists below (stock, size, sections, tiers, portions) are cheap pre-filters;
 * `fits` runs the hub validator on each candidate and is what guarantees an offer.
 */
class Clarifier {
  /** Structure checks only (validateCart): the channel is what matters here. */
  private readonly ctx = PricingContextSchema.parse({
    locationId: 'clarify',
    at: '2026-01-01T12:00:00Z',
    channel: CHANNEL,
    fulfillmentType: 'PICKUP',
  });

  constructor(
    private readonly index: MenuIndex,
    private readonly cart: Pick<Cart, 'lines'>,
    private readonly when: ClarifyTime | undefined,
  ) {
    this.before = new Set(this.problems(cart).map(key));
  }

  /** Items the agent may order now: active, in stock, in an active category, sold by phone. */
  private sellable(item: MenuItem): boolean {
    return (
      item.active &&
      item.available &&
      this.index.categories.get(item.categoryId)?.active === true &&
      (item.channels === undefined || item.channels.includes(CHANNEL))
    );
  }

  /** The size key a line (and every section of it) comes in. */
  private sizeKeyOf(line: CartLine): string | undefined {
    return this.index.variants.get(line.itemId)?.get(line.variantId)?.sizeKey;
  }

  /** The item an error's options belong to: the section's pizza, else the line's item. */
  private itemAt(place: Place): MenuItem | undefined {
    const id = place.part?.itemId ?? place.line?.itemId;
    return id === undefined ? undefined : this.index.items.get(id);
  }

  /** Items that could stand in at this place (a section needs a pizza in the line's size). */
  private itemsFor(place: Place): MenuItem[] {
    const sizeKey = place.line === undefined ? undefined : this.sizeKeyOf(place.line);
    return this.index.menu.items.filter(
      (item) =>
        this.sellable(item) &&
        (place.part === undefined ||
          (item.kind === 'PIZZA' &&
            item.variants.some((v) => v.sizeKey === sizeKey && variantAvailable(v)))),
    );
  }

  /** Options the item offers in this size, in stock; with the choice each sits in. */
  private offered(item: MenuItem, sizeKey: string | undefined, group?: MenuModifierGroup) {
    const seen = new Set<string>();
    const out: MenuModifier[] = [];
    for (const g of group === undefined ? this.index.groupsForItem(item) : [group]) {
      for (const id of g.modifierIds) {
        const m = this.index.modifiers.get(id);
        if (
          m === undefined ||
          seen.has(id) ||
          !m.active ||
          !m.available ||
          (m.sizeKeys !== undefined && (sizeKey === undefined || !m.sizeKeys.includes(sizeKey)))
        )
          continue;
        seen.add(id);
        out.push(m);
      }
    }
    return out;
  }

  /** Toppings already on the pizza at this place (a section's own, or the whole line's). */
  private included(place: Place): Set<string> {
    const recipe = (id: string | undefined) =>
      (id === undefined ? undefined : this.index.items.get(id))?.recipe?.includedModifierIds ?? [];
    if (place.part !== undefined) return new Set(recipe(place.part.itemId));
    const parts = place.line?.sections?.parts;
    if (parts !== undefined) return new Set(parts.flatMap((p) => recipe(p.itemId)));
    return new Set(recipe(place.line?.itemId));
  }

  /** The cart's own problems, keyed to compare with a candidate's. */
  private problems(cart: Pick<Cart, 'lines'>): PricingError[] {
    const errors = new ErrorCollector();
    validateCart({ ...EMPTY_CART, lines: cart.lines }, this.ctx, this.index, errors);
    return errors.errors;
  }
  private readonly before: Set<string>;

  /**
   * Whether `optionId`, put in as the clarification says, fits: the hub's own validator
   * finds nothing wrong where it went (the selection, or the item, size, sections, combo
   * and options of the line or section it replaces), and no new choice rule breaks on that
   * line or section. Anything the hub would refuse is never offered.
   */
  private fits(
    error: PricingError,
    fix: Clarification['fix'],
    optionId: string,
    all: AiClarificationOption[],
  ): boolean {
    const path = error.path ?? '';
    const steps = path.split('.');
    const field = steps.at(-1) ?? '';
    // The line or section the change happens in: "lines.N" or "lines.N.sections.parts.K".
    const holder = /^lines\.\d+(?:\.sections\.parts\.\d+)?/.exec(path)?.[0] ?? path;
    const banned: string[] = [];
    if (fix === 'replace') {
      if (SELECTION_FIELDS.has(field)) banned.push(steps.slice(0, -1).join('.'));
      else if (field === 'itemId' || field === 'variantId') {
        banned.push(path, `${holder}.modifiers`);
        if (holder === steps.slice(0, 2).join('.'))
          banned.push(`${holder}.variantId`, `${holder}.sections`, `${holder}.combo`);
      } else banned.push(path);
    } else if (fix === 'add') {
      const selections =
        locate(this.cart, holder).part?.modifiers ??
        locate(this.cart, holder).line?.modifiers ??
        [];
      banned.push(`${holder}.modifiers.${String(selections.length)}`);
    }
    const next = applyClarification(this.cart, { path, fix, options: all }, optionId);
    return this.problems(next).every((e) => {
      const at = e.path ?? '';
      if (banned.some((b) => at === b || at.startsWith(`${b}.`))) return false;
      // A choice rule on this line or section that was not broken before. A choice still
      // to make is not one: it is the next question (a 2 liter soda still needs a flavor).
      if (at === holder && e.code !== 'REQUIRED_GROUP_MISSING' && !this.before.has(key(e)))
        return false;
      return !(e.code === error.code && at === path && e.groupId === error.groupId);
    });
  }

  explain(error: PricingError): Clarification {
    const base = {
      code: error.code,
      message: error.message,
      ...(error.path === undefined ? {} : { path: error.path }),
      ...(error.lineId === undefined ? {} : { lineId: error.lineId }),
    };
    const answer = this.answer(error, locate(this.cart, error.path));
    const options = (answer?.options ?? [])
      // The caller's own picks are listed as they are; anything offered must fit.
      .filter(
        (o, _i, all) =>
          answer !== undefined &&
          (answer.fix === 'keep' || this.fits(error, answer.fix, o.id, all)),
      )
      .slice(0, answer?.limit ?? MAX_OPTIONS);
    // Nothing to offer: read the question (or the hub's message) and let the caller say.
    if (answer === undefined || options.length === 0)
      return { ...base, ask: answer?.fallback ?? speak(error.message), fix: 'none', options: [] };
    return {
      ...base,
      ask: answer.ask(options.map((o) => o.name)),
      fix: answer.fix,
      ...(answer.keep === undefined ? {} : { keep: answer.keep }),
      options,
    };
  }

  /** The sentence that is true for a STORE_CLOSED refusal at `when`; never "We're open." */
  private closedSentence(error: PricingError): string {
    const when = this.when;
    if (when === undefined) return speak(error.message);
    const { hours, lastOrder } = this.index.menu;
    const status = (fulfillmentType: FulfillmentType) =>
      storeStatus(hours, when.at, when.timeZone, { lastOrder, fulfillmentType, channel: CHANNEL });
    // The order type the caller gave; else pickup, and a delivery-only limit after that.
    const tried: FulfillmentType[] =
      when.fulfillmentType === undefined ? ['PICKUP', 'DELIVERY'] : [when.fulfillmentType];
    const closed = tried.map(status).find((s) => !s.open);
    // Not closed by any reading here (the refusal was priced at another instant): the
    // engine's own sentence, rather than telling a refused caller the shop is open.
    return closed === undefined ? speak(error.message) : storeMessage(closed);
  }

  private answer(
    error: PricingError,
    place: Place,
  ):
    | {
        fix: Clarification['fix'];
        options: AiClarificationOption[];
        ask: (names: string[]) => string;
        /** The question when there is nothing to offer. */
        fallback?: string;
        keep?: number;
        /** At most this many of the options that fit (default six). */
        limit?: number;
      }
    | undefined {
    const { line, selection, field } = place;
    const item = this.itemAt(place);
    const sizeKey = line === undefined ? undefined : this.sizeKeyOf(line);
    const modifier =
      selection === undefined ? undefined : this.index.modifiers.get(selection.modifierId);

    switch (error.code) {
      case 'ITEM_UNKNOWN': {
        const said = (place.part?.itemId ?? line?.itemId ?? '').replace(/_/g, ' ');
        const guess = nearest(said, this.itemsFor(place));
        return {
          fix: 'replace',
          options: guess.entries.map(option),
          limit: guess.limit,
          ask: (names) => `We don't have "${said}". Did you mean ${either(names)}?`,
          fallback: `We don't have "${said}". What would you like instead?`,
        };
      }
      case 'ITEM_UNAVAILABLE':
      case 'ITEM_NOT_ON_CHANNEL': {
        if (item === undefined) return undefined;
        const why =
          error.code === 'ITEM_UNAVAILABLE'
            ? `${item.name} is out right now`
            : `${item.name} can't be ordered by phone`;
        const alternatives = this.itemsFor(place).filter(
          (i) => i.id !== item.id && i.categoryId === item.categoryId && i.kind === item.kind,
        );
        return {
          fix: 'replace',
          options: alternatives.map(option),
          limit: MAX_GUESSES,
          ask: (names) => `${why}. Would you like ${either(names)} instead?`,
          fallback: `${why}. What would you like instead?`,
        };
      }
      case 'VARIANT_UNKNOWN': {
        if (item === undefined) return undefined;
        const sizes = [...item.variants].sort((x, y) => x.sortOrder - y.sortOrder);
        return {
          fix: 'replace',
          options: sizes.map(option),
          // One size that fits: say so and ask yes or no, not "What size: Large?".
          ask: (names) => {
            const [only] = names;
            if (names.length !== 1 || only === undefined)
              return `What size ${item.name}: ${either(names)}?`;
            return sizes.length === 1
              ? `The ${item.name} only comes in ${only}. Would you like ${a(only)}?`
              : `Only ${a(only)} ${item.name} fits this order. Would you like ${a(only)}?`;
          },
        };
      }
      case 'VARIANT_UNAVAILABLE': {
        // Q-80: the size is sold out today. On the line, offer the sizes still in stock; in
        // a section, other pizzas that are in stock in the line's size.
        if (item === undefined || line === undefined) return undefined;
        const sizeKey = this.sizeKeyOf(line);
        const size = item.variants.find((v) => v.sizeKey === sizeKey)?.name ?? 'That size';
        const why = `${size} ${item.name} is sold out right now`;
        const options =
          field === 'variantId'
            ? item.variants
                .filter(variantAvailable)
                .sort((a, b) => a.sortOrder - b.sortOrder)
                .map(option)
            : this.itemsFor(place)
                .filter((i) => i.id !== item.id)
                .map(option);
        return {
          fix: 'replace',
          options,
          ...(field === 'variantId' ? {} : { limit: MAX_GUESSES }),
          ask: (names) => `${why}. Would you like ${either(names)} instead?`,
          fallback: `${why}. What would you like instead?`,
        };
      }
      case 'MODIFIER_UNKNOWN':
      case 'MODIFIER_NOT_ALLOWED': {
        if (item === undefined || selection === undefined || field !== 'modifierId')
          return undefined;
        const offered = this.offered(item, sizeKey).filter((m) => m.id !== selection.modifierId);
        const said = modifier?.name ?? selection.modifierId.replace(/_/g, ' ');
        // Close names; else the whole choice when it is short enough to read out.
        const guess = nearest(said, offered);
        const options =
          guess.entries.length > 0 || offered.length > MAX_OPTIONS ? guess.entries : offered;
        const lead =
          error.code === 'MODIFIER_UNKNOWN'
            ? `We don't have "${said}" for the ${item.name}.`
            : speak(error.message);
        return {
          fix: 'replace',
          options: options.map(option),
          limit: guess.entries.length > 0 ? guess.limit : MAX_OPTIONS,
          ask: (names) => `${lead} Would you like ${either(names)}?`,
          fallback: `${lead} What would you like instead?`,
        };
      }
      case 'MODIFIER_UNAVAILABLE': {
        if (item === undefined || modifier === undefined) return undefined;
        const group = this.index.groupOfModifierForItem(item, modifier.id);
        const same = this.offered(item, sizeKey, group).filter((m) => m.id !== modifier.id);
        const guess = nearest(modifier.name, same);
        const options =
          guess.entries.length > 0 || same.length > MAX_OPTIONS ? guess.entries : same;
        return {
          fix: 'replace',
          options: options.map(option),
          limit: guess.entries.length > 0 ? guess.limit : MAX_OPTIONS,
          ask: (names) =>
            `${modifier.name} is out right now. Would you like ${either(names)} instead?`,
          fallback: `${modifier.name} is out right now. What would you like instead?`,
        };
      }
      case 'INVALID_PORTION': {
        if (item === undefined || modifier === undefined || selection === undefined)
          return undefined;
        if (field !== 'portion')
          // A whole-pizza option inside a section: it moves to the whole pizza.
          return {
            fix: 'none',
            options: [],
            ask: () => '',
            fallback: `${modifier.name} goes on the whole pizza, not one part. Should it go on the whole pizza?`,
          };
        const group = this.index.groupOfModifierForItem(item, modifier.id);
        const variant =
          line === undefined
            ? undefined
            : this.index.variants.get(line.itemId)?.get(line.variantId);
        // The parts the AI menu offers for this option on this size (ai-menu.ts goesOnParts).
        const splittable =
          place.part === undefined &&
          selection.action !== 'SUBSTITUTE' &&
          group !== undefined &&
          variant !== undefined &&
          goesOnParts(item, group, modifier, [variant]);
        const portions: Portion[] = splittable
          ? ['WHOLE', ...this.index.menu.policies.portionModes.filter((p) => p !== 'WHOLE')]
          : ['WHOLE'];
        // A soda or a sandwich has no parts: say so in its own word, not "the whole pizza".
        if (item.kind !== 'PIZZA')
          return {
            fix: 'replace',
            options: [{ id: 'WHOLE', name: `the whole ${item.name}` }],
            ask: () =>
              `${modifier.name} can't go on part of ${a(item.name)}. Is ${a(item.name)} with ${modifier.name} all right?`,
          };
        // A topping on a size that is made whole (a Personal): the size is the reason.
        const madeWhole =
          group?.portionable === true &&
          modifier.allowsPortions &&
          selection.action !== 'SUBSTITUTE' &&
          variant?.allowsSections === false;
        return {
          fix: 'replace',
          options: portions
            .filter((p) => p !== selection.portion)
            .map((p) => ({ id: p, name: PORTION_NAMES[p] })),
          ask: (names) =>
            names.length === 1
              ? `${madeWhole ? `${A(variant.name)} pizza is made whole, so ` : ''}${modifier.name} goes on ${names[0] ?? ''}. Is that all right?`
              : `Where should ${modifier.name} go: ${either(names)}?`,
        };
      }
      case 'INVALID_ACTION': {
        if (item === undefined || modifier === undefined || selection === undefined)
          return undefined;
        const included = this.included(place);
        if (field === 'replacesModifierId') {
          const strict = this.index.menu.policies.substitutionHigherTier === 'NOT_ALLOWED';
          const swappable = [...included]
            .map((id) => this.index.modifiers.get(id))
            .filter(
              (m): m is MenuModifier =>
                m !== undefined &&
                m.id !== modifier.id &&
                (!strict || tierRank(modifier.tier) <= tierRank(m.tier)),
            );
          return {
            fix: 'replace',
            options: swappable.map(option),
            ask: (names) =>
              names.length === 1
                ? `${modifier.name} can replace ${names[0] ?? ''} on the ${item.name}. Should it replace ${names[0] ?? ''}?`
                : `Which topping should ${modifier.name} replace on the ${item.name}: ${either(names)}?`,
            fallback: `${speak(error.message)} Should ${modifier.name} be added instead?`,
          };
        }
        if (field !== 'action') return undefined;
        const group = this.index.groupOfModifierForItem(item, modifier.id);
        if (group === undefined) return undefined;
        // Taking off something the item does not come with: say so, and offer to add it.
        if (
          selection.action === 'REMOVE' &&
          !included.has(modifier.id) &&
          !group.defaultModifierIds.includes(modifier.id)
        ) {
          const lead = `The ${item.name} doesn't come with ${modifier.name}, so there is nothing to take off.`;
          return {
            fix: 'replace',
            options: [{ id: 'ADD', name: ACTION_NAMES.ADD ?? 'regular' }],
            ask: () => `${lead} Would you like to add it?`,
            fallback: `${lead} Should we leave it off?`,
          };
        }
        // The amounts the AI menu offers for this option on this item (ai-menu.ts).
        const actions = optionActions(group, modifier, included.has(modifier.id));
        const refused = AMOUNT_WORDS[selection.action] ?? selection.action.toLowerCase();
        return {
          fix: 'replace',
          options: actions
            .filter((x) => x !== selection.action)
            .map((x) => ({ id: x, name: ACTION_NAMES[x] ?? x.toLowerCase() })),
          ask: (names) =>
            names.length === 1 && names[0] === ACTION_NAMES.ADD
              ? `${modifier.name} can't be ordered ${refused}. Would you like ${modifier.name} as it comes?`
              : `How would you like ${modifier.name} on the ${item.name}: ${either(names)}?`,
        };
      }
      case 'REQUIRED_GROUP_MISSING': {
        const group =
          error.groupId === undefined ? undefined : this.index.groups.get(error.groupId);
        if (item === undefined || group === undefined) return undefined;
        return {
          fix: 'add',
          options: this.offered(item, sizeKey, group).map(option),
          ask: (names) =>
            names.length === 1
              ? `The ${item.name} needs a ${group.name.toLowerCase()}, and ${names[0] ?? ''} is the one we have. Would you like ${names[0] ?? ''}?`
              : `${item.name} needs a ${group.name.toLowerCase()}: ${either(names)}?`,
        };
      }
      case 'GROUP_NOT_APPLICABLE': {
        // A dressing with chips: the caller either changes the side or drops the dressing,
        // two different fixes, so ask instead of offering one.
        const group =
          error.groupId === undefined ? undefined : this.index.groups.get(error.groupId);
        if (item === undefined || group === undefined || modifier === undefined) return undefined;
        const triggers = (group.requiresModifierIds ?? []).map(
          (id) => this.index.modifiers.get(id)?.name ?? id.replace(/_/g, ' '),
        );
        return {
          fix: 'none',
          options: [],
          ask: () => '',
          fallback: `${modifier.name} comes only with ${either(triggers)}. Would you like ${either(triggers)}, or no ${group.name.toLowerCase()}?`,
        };
      }
      case 'MAX_SELECTIONS_EXCEEDED': {
        const group =
          error.groupId === undefined ? undefined : this.index.groups.get(error.groupId);
        if (item === undefined || group === undefined || group.maxSelect === null) return undefined;
        const max = group.maxSelect;
        const chosen = new Map<string, MenuModifier>();
        for (const sel of (place.part ?? line)?.modifiers ?? []) {
          const m = this.index.modifiers.get(sel.modifierId);
          // Grouped the way the validator groups them (an option may sit in two choices).
          if (
            m !== undefined &&
            sel.action !== 'REMOVE' &&
            this.index.groupOfModifierForItem(item, m.id)?.id === group.id
          )
            chosen.set(m.id, m);
        }
        // More than can be listed: ask instead of offering a partial list to keep from.
        if (chosen.size > MAX_OPTIONS) return undefined;
        return {
          fix: 'keep',
          keep: max,
          options: [...chosen.values()].map(option),
          ask: (names) =>
            `${item.name} takes ${max === 1 ? 'one' : `up to ${String(max)}`} ${group.name.toLowerCase()}: ${either(names)}?`,
        };
      }
      case 'SECTIONS_INVALID': {
        const styles = this.index.menu.policies.sectionStyles.map((s) =>
          s === 'HALVES' ? 'in half' : `in ${s.toLowerCase()}`,
        );
        const fallback = `How should the pizza be split: ${either(styles)}, with each part a pizza we make in that size?`;
        if (item === undefined) return { fix: 'none', options: [], ask: () => '', fallback };
        if (item.kind !== 'PIZZA')
          return {
            fix: 'none',
            options: [],
            ask: () => '',
            fallback: `${item.name} can't be split. Would you like it whole?`,
          };
        // A size sold whole only (a Personal): name the size, and the larger sizes that can
        // be split. Nothing to pick: the sections are the problem, not one field, and the
        // clarification's path is the hub error's (lines.N.sections), so a size cannot be
        // offered as a replace there.
        const variant =
          line === undefined
            ? undefined
            : this.index.variants.get(line.itemId)?.get(line.variantId);
        if (variant === undefined || variant.allowsSections || place.part !== undefined)
          return { fix: 'none', options: [], ask: () => '', fallback };
        const larger = item.variants
          .filter((v) => v.allowsSections && v.sortOrder > variant.sortOrder)
          .sort((x, y) => x.sortOrder - y.sortOrder)
          .map((v) => v.name);
        return {
          fix: 'none',
          options: [],
          ask: () => '',
          fallback:
            larger.length === 0
              ? `${A(variant.name)} pizza can't be split. Would you like it whole?`
              : `${A(variant.name)} pizza can't be split. Would you like it whole, or a larger size (${either(larger)})?`,
        };
      }
      case 'STORE_CLOSED':
        // Say when orders are taken again, as the status route does: the same hours, the same
        // last-order times, this channel and the order type that was priced.
        if (this.when === undefined) return undefined;
        return { fix: 'none', options: [], ask: () => '', fallback: this.closedSentence(error) };
      case 'LINE_ID_DUPLICATE':
        // The agent's own mistake, not something to ask a caller about.
        return {
          fix: 'none',
          options: [],
          ask: () => '',
          fallback: 'Give every line of the cart its own lineId and send it again.',
        };
      case 'QUANTITY_INVALID':
        return {
          fix: 'none',
          options: [],
          ask: () => '',
          fallback: `How many${item === undefined ? '' : ` ${item.name}`} would you like?`,
        };
      default:
        return undefined;
    }
  }
}

/**
 * Pricing problems in an AI cart, explained for the caller (M7-T04, BLUEPRINT §11.2):
 * one clarification per error, in the same order, each with a question in menu names
 * and real options that fit that line (in stock, sold by phone, offered in that size).
 * Pure; the cart is the one the agent sent, so every path points into it.
 */
export function clarifyForAgent(
  errors: readonly PricingError[],
  cart: Pick<Cart, 'lines'>,
  menu: MenuDocument,
  when?: ClarifyTime,
): Clarification[] {
  const clarifier = new Clarifier(indexMenu(menu), cart, when);
  return errors.map((error) => clarifier.explain(error));
}
