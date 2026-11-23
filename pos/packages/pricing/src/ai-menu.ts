import {
  AI_MENU_SCHEMA_VERSION,
  SECTION_PORTIONS,
  type AiMenuItem,
  type AiMenuSchema,
  type MenuDocument,
  type MenuItem,
  type MenuModifier,
  type MenuModifierGroup,
  type MenuVariant,
  type ModifierAction,
  type Portion,
  type SectionStyle,
  variantAvailable,
} from '@cassidys/contracts';
import { tierRank } from './engine/validate';

export interface PublishedMenuMeta {
  menuVersionId: string;
  version: number;
  publishedAt: string;
}

const CHANNEL = 'AI_PHONE';

/**
 * The actions a caller may ask for with one option of one choice (shared with the
 * clarifier, so a question about an amount offers what the schema offers).
 *
 * - ADD always.
 * - Amounts (LIGHT, ON_SIDE, and EXTRA/DOUBLE where the option `allowsExtra`) only where
 *   an amount means something: options of a toppings choice (`portionable`), or an option
 *   the menu marks `allowsExtra` in a choice that takes more than one pick (the Pizza
 *   Sandwich's toppings). A single pick (crust, sauce, flavour, wing style, dressing, a
 *   sandwich's cheese or side) is a choice, not an amount: "light pan crust" or "Coke on
 *   the side" mean nothing, so it offers ADD (and REMOVE below) only. The hub may accept
 *   more; the schema promises only what makes sense and what the hub accepts.
 * - REMOVE where the option is on the item and may come off: an included topping of a
 *   specialty, or a default the choice keeps its minimum without.
 */
export function optionActions(
  group: MenuModifierGroup,
  modifier: MenuModifier,
  isIncluded: boolean,
): ModifierAction[] {
  const actions: ModifierAction[] = ['ADD'];
  const takesAmounts = group.portionable || (modifier.allowsExtra && group.maxSelect !== 1);
  if (takesAmounts) actions.push('LIGHT', 'ON_SIDE');
  if (takesAmounts && modifier.allowsExtra) actions.push('EXTRA', 'DOUBLE');
  const isDefault = group.defaultModifierIds.includes(modifier.id);
  if (isIncluded || (isDefault && group.defaultModifierIds.length - 1 >= group.minSelect))
    actions.push('REMOVE');
  return actions;
}

/**
 * Whether an option may go on part of a pizza in one of these sizes: a topping (a
 * `portionable` choice and an option that `allowsPortions`) on a pizza size that can be
 * split. A Personal pizza is made whole, and a soda or a sandwich has no halves, so their
 * options list ["WHOLE"] only (the hub accepts a half topping on a Personal today; the
 * schema does not offer one).
 */
export function goesOnParts(
  item: Pick<MenuItem, 'kind'>,
  group: MenuModifierGroup,
  modifier: MenuModifier,
  sizes: readonly Pick<MenuVariant, 'allowsSections'>[],
): boolean {
  return (
    item.kind === 'PIZZA' &&
    group.portionable &&
    modifier.allowsPortions &&
    sizes.some((v) => v.allowsSections)
  );
}

/** Plain code-unit order: the same on every machine (localeCompare depends on ICU). */
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The published menu as the AI phone agent reads it (M7-T01). Pure and deterministic.
 * Actions and portions are what makes sense for the option (optionActions, goesOnParts)
 * and pass the hub's validator (engine/validate.ts): a single selection the schema offers
 * never makes the hub refuse the line. Offered implies accepted, not the other way round. Items for
 * other channels and inactive items, categories and options are left out; out-of-stock
 * ones stay in with `available: false` so the agent can say so.
 */
export function buildAiMenu(menu: MenuDocument, meta: PublishedMenuMeta): AiMenuSchema {
  const categories = new Map(menu.categories.filter((c) => c.active).map((c) => [c.id, c]));
  const groups = new Map(menu.modifierGroups.map((g) => [g.id, g]));
  const modifiers = new Map(menu.modifiers.filter((m) => m.active).map((m) => [m.id, m]));
  const { policies } = menu;

  const items: AiMenuItem[] = menu.items
    .filter(
      (item) =>
        item.active &&
        categories.has(item.categoryId) &&
        (item.channels === undefined || item.channels.includes(CHANNEL)),
    )
    .sort(
      (a, b) =>
        (categories.get(a.categoryId)?.sortOrder ?? 0) -
          (categories.get(b.categoryId)?.sortOrder ?? 0) ||
        a.sortOrder - b.sortOrder ||
        byText(a.name, b.name) ||
        byText(a.id, b.id),
    )
    .map((item) => {
      const sorted = [...item.variants].sort((a, b) => a.sortOrder - b.sortOrder);
      // Q-80: a size sold out today is left out; with every size out the item is unavailable.
      const inStock = sorted.filter(variantAvailable);
      const variants = inStock.length > 0 ? inStock : sorted;
      const included = (item.recipe?.includedModifierIds ?? []).filter((id) => modifiers.has(id));
      const choices = item.modifierGroupIds
        .map((id) => groups.get(id))
        .filter((g): g is MenuModifierGroup => g !== undefined)
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((group) => ({
          id: group.id,
          name: group.name,
          minSelect: group.minSelect,
          maxSelect: group.maxSelect,
          // A default sold out today is left off by the hub, so it is no default (Q-80).
          defaultOptionIds: group.defaultModifierIds.filter(
            (id) => modifiers.get(id)?.available === true,
          ),
          toppings: group.portionable,
          // Asked only with one of these (groupApplies); the hub refuses its options otherwise.
          ...(group.requiresModifierIds === undefined
            ? {}
            : { requiresOptionIds: [...group.requiresModifierIds] }),
          options: group.modifierIds
            .map((id) => modifiers.get(id))
            .filter((m): m is MenuModifier => m !== undefined)
            .map((modifier) => {
              const sizes = variants.filter(
                (v) => modifier.sizeKeys === undefined || modifier.sizeKeys.includes(v.sizeKey),
              );
              const actions = optionActions(group, modifier, included.includes(modifier.id));
              // Substitutions swap one of the pizza's included toppings for this one.
              const replaces =
                group.portionable && !included.includes(modifier.id)
                  ? included.filter((id) => {
                      const old = modifiers.get(id);
                      return (
                        old !== undefined &&
                        (policies.substitutionHigherTier !== 'NOT_ALLOWED' ||
                          tierRank(modifier.tier) <= tierRank(old.tier))
                      );
                    })
                  : [];
              if (replaces.length > 0) actions.push('SUBSTITUTE');
              const portions: Portion[] = goesOnParts(item, group, modifier, sizes)
                ? ['WHOLE', ...policies.portionModes.filter((p) => p !== 'WHOLE')]
                : ['WHOLE'];
              return {
                id: modifier.id,
                name: modifier.name,
                aliases: [...modifier.aliases],
                available: modifier.available,
                ...(modifier.sizeKeys === undefined ? {} : { sizeIds: sizes.map((v) => v.id) }),
                actions,
                portions,
                tier: modifier.tier,
                ...(replaces.length > 0 ? { replacesOptionIds: replaces } : {}),
                priceCentsBySize: Object.fromEntries(
                  sizes.map((v) => [
                    v.id,
                    modifier.pricesBySize[v.sizeKey] ?? modifier.defaultPriceCents,
                  ]),
                ),
              };
            }),
        }));
      return {
        id: item.id,
        name: item.name,
        aliases: [...item.aliases],
        category: categories.get(item.categoryId)?.name ?? item.categoryId,
        kind: item.kind,
        ...(item.description === undefined ? {} : { description: item.description }),
        available: item.available && inStock.length > 0,
        sizes: variants.map((v) => ({
          id: v.id,
          sizeKey: v.sizeKey,
          name: v.name,
          priceCents: v.priceCents,
          splittable: item.kind === 'PIZZA' && v.allowsSections,
        })),
        choices,
        includedOptionIds: included,
      };
    });

  const styles = policies.sectionStyles;
  const sectionStyles = Object.fromEntries(
    styles.map((style) => [style, [...SECTION_PORTIONS[style]]]),
  ) as Partial<Record<SectionStyle, Portion[]>>;

  const rules = [
    'The hub prices every order. Prices here are for reading back only; get the total from the hub quote before confirming with the caller.',
    'Never order an item or option with available false; tell the caller it is out right now. Sizes that are out right now are not listed.',
    'An included topping or a default with available false is left off by the hub, and the quote warnings say so: tell the caller before confirming.',
    'Ask GET /v1/integrations/ai-orders/status at the start of each call and read its message; when acceptingOrders is false, tell the caller instead of ordering. No answer means the store is offline.',
    'The hub refuses orders while the store is closed; tell the caller instead of retrying.',
    'Each choice needs at least minSelect options; when the caller picks none, the default options count. Choosing any option in a choice replaces its defaults.',
    'maxSelect limits the options added to one choice; removals do not count.',
    'A choice with requiresOptionIds is asked only when the line has one of those options (a sandwich asks the dressing only with a side salad): then its minSelect applies; otherwise do not ask it and send none of its options.',
    'REMOVE only the options that list it. SUBSTITUTE swaps an included topping for this option: send the replaced option as replacesModifierId, one of replacesOptionIds. On a split pizza, send a swap in the section whose pizza has that topping, never on the whole pizza.',
    `To split a pizza, use one style per pizza (${styles.map((s) => s.toLowerCase()).join(', ')}) and only sizes with splittable true. Every section's pizza must come in the same sizeKey; inside a section, toppings take portion WHOLE, and only choices with toppings true may go in a section. A specialty's own choice that the plain pizza does not have (such as Pesto Chicken's bacon) goes in that specialty's section, and a required one must be answered there.`,
    'A size with splittable false is made whole: every option on it takes portion WHOLE, so do not put a topping on half of it.',
    'Send each topping once per pizza: on the whole pizza or on its parts, never both. For more of a topping on one part, send it for each part with EXTRA on the part that gets more (Pepperoni EXTRA on LEFT and Pepperoni on RIGHT), not Pepperoni on the whole pizza and again on LEFT.',
    'Never ask for or repeat card numbers. Card payments happen on the shop reader or a hosted payment link.',
  ];
  if (menu.status === 'placeholder')
    rules.push('This menu is a placeholder: prices are not final, so do not promise them.');

  return {
    schemaVersion: AI_MENU_SCHEMA_VERSION,
    locationId: menu.locationId,
    menuVersionId: meta.menuVersionId,
    version: meta.version,
    publishedAt: meta.publishedAt,
    menuStatus: menu.status,
    currency: 'USD',
    sectionStyles,
    items,
    rules,
  };
}
