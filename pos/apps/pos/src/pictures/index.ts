/**
 * Real pictures for the order buttons (wave 17, the owner's request of 2026-11-13).
 *
 * Every file in this folder is a 256 x 256 WebP photo (or a brand's SVG wordmark) bundled
 * with the POS, so the pictures work with the internet down and Vite fingerprints them.
 * Where each one came from, and its licence, is in docs/design/PICTURE_CREDITS.md; a file
 * without a line there must not ship (a test checks).
 *
 * Lookup order (see `photoFor`): the menu id (a photo, or null where the drawing is kept on
 * purpose), then a keyword in the name for an id the map does not know (renamed or new
 * entries), then nothing, and the caller draws its own picture.
 */

export type PhotoKind = 'photo' | 'logo';

export interface Photo {
  /** The bundled file's URL. */
  readonly src: string;
  /** The file's name in this folder, without its extension. */
  readonly key: string;
  /** A wordmark is shown whole on white; a photo fills its square. */
  readonly kind: PhotoKind;
}

const files = import.meta.glob<string>('./*.{webp,svg}', {
  eager: true,
  import: 'default',
  query: '?url',
});

/** Every bundled picture by file name (no extension). */
export const PHOTO_FILES: Readonly<Record<string, Photo>> = Object.fromEntries(
  Object.entries(files).map(([path, src]) => {
    const file = path.replace(/^\.\//, '');
    const key = file.replace(/\.(webp|svg)$/, '');
    return [key, { src, key, kind: file.endsWith('.svg') ? 'logo' : 'photo' } satisfies Photo];
  }),
);

/** Menu items (ids as in packages/testing/src/menu/cassidys-menu.ts) to their picture. */
export const ITEM_PHOTOS: Readonly<Record<string, string | null>> = {
  // The owner's own photos from cassidyspizza.com/menu.
  pizza_cheese: 'site-create-your-own',
  pizza_combination: 'site-combination',
  pizza_vegetarian_combo: 'site-vegetarian-combo',
  pizza_all_meat: 'site-all-meat-combo',
  pizza_italian_delight: 'site-italian-delight',
  pizza_chicken_delight: 'site-chicken-delight',
  pizza_veggie_delight: 'site-veggie-delight',
  pizza_pesto_lovers: 'site-pesto-lovers-delight',
  pizza_bacon_supreme: 'site-bacon-supreme',
  pizza_mexican_combo: 'site-mexican-combo',
  pizza_bbq: 'site-bbq-chicken',
  // Supplied by the owner on 2026-11-13.
  pizza_hawaiian: 'owner-hawaiian',
  wings_5: 'site-buffalo-wings',
  wings_10: 'site-buffalo-wings',
  garlic_bread: 'site-garlic-bread',
  garlic_twists: 'site-garlic-twists',
  breadsticks: 'site-bread-sticks',
  salad: 'site-to-go-salad',
  // The site has one sandwich photo, "Oven-Baked Sandwich", for every sandwich.
  sandwich_pastrami: 'site-oven-baked-sandwich',
  sandwich_salami: 'site-oven-baked-sandwich',
  sandwich_ham: 'site-oven-baked-sandwich',
  sandwich_turkey: 'site-oven-baked-sandwich',
  sandwich_combo: 'site-oven-baked-sandwich',
  sandwich_pizza: 'site-oven-baked-sandwich',
  // Openly licensed photos. Every bottle flavour (Coke, Diet Coke, Sprite) is a Coca-Cola
  // drink, so a Coca-Cola bottle is honest for the 16 oz tile.
  soda_16oz: 'bottled-soda',
  fountain_soda: 'fountain-soda',
  // Kept drawn: the site has no photo, Commons has no honest match, and a 2 litre comes in
  // flavours of more than one brand.
  pizza_strawberry: null,
  pizza_pesto_chicken: null,
  soda_2l: null,
  // Wave 20 (owner, 2026-11-14): the Sides reuse the ingredient photos already bundled and
  // credited. Named here because "BBQ Sauce" would otherwise match the BBQ Chicken pizza.
  sd_ranch: 'ranch',
  sd_chips: 'chips',
  sd_jalapenos: 'jalapeno',
  sd_bbq_sauce: 'bbq-sauce',
  sd_anchovies: 'anchovies',
};

/** Modifiers to their picture. "No …" and "Extra …" get the drawn slash or plus on top. */
export const MODIFIER_PHOTOS: Readonly<Record<string, string | null>> = {
  light_sauce: 'tomato-sauce',
  extra_sauce: 'tomato-sauce',
  no_sauce: 'tomato-sauce',
  pesto_sauce: 'pesto-sauce',
  creamy_sauce: 'creamy-sauce',
  bbq_sauce: 'bbq-sauce',
  extra_cheese: 'mozzarella',
  light_cheese: 'mozzarella',
  no_cheese: 'mozzarella',
  pepperoni: 'pepperoni',
  salami: 'salami',
  sausage: 'sausage',
  linguica: 'linguica',
  ham: 'ham',
  bacon: 'bacon',
  chicken: 'chicken',
  chorizo: 'chorizo',
  anchovies: 'anchovies',
  mushroom: 'mushroom',
  bell_pepper: 'bell-pepper',
  black_olives: 'black-olives',
  tomatoes: 'tomatoes',
  white_onion: 'white-onion',
  red_onion: 'red-onion',
  jalapeno: 'jalapeno',
  artichoke_hearts: 'artichoke-hearts',
  pineapple: 'pineapple',
  zucchini: 'zucchini',
  garlic: 'garlic',
  seasoning: 'seasoning',
  strawberries: 'strawberries',
  cream_cheese: 'cream-cheese',
  bread_add_cheese: 'site-garlic-bread-cheese',
  ranch_dressing: 'ranch',
  thousand_island: 'thousand-island',
  italian_dressing: 'italian-dressing',
  blue_cheese: 'blue-cheese-dressing',
  pc_bacon: 'bacon',
  pc_no_bacon: 'bacon',
  side_chips: 'chips',
  // The shop's own salad photo stands for the side green salad.
  side_salad: 'site-to-go-salad',
  // Wave 19 (owner, 2026-11-14): "a yellow American cheese", replacing the pale one.
  sw_american: 'american-cheese-slice',
  sw_swiss: 'swiss-cheese',
  sw_extra_cheese: 'american-cheese-slice',
  sw_no_cheese: 'american-cheese-slice',
  sw_onion: 'white-onion',
  sw_red_onion: 'red-onion',
  sw_jalapeno: 'jalapeno',
  // Wave 18: the sandwich meat add-ons (the "add" shows as the Extra tiles' green plus).
  sw_add_pastrami: 'pastrami',
  sw_add_salami: 'salami',
  sw_add_ham: 'ham',
  sw_add_turkey: 'turkey',
  sw_add_pepperoni: 'pepperoni',
  // Wave 19: what a meat sandwich comes with (shown included; a NO badge when taken off).
  sw_lettuce: 'lettuce',
  sw_tomato: 'tomatoes',
  sw_mayo: 'mayonnaise',
  sw_mustard: 'mustard',
  // The brands' own wordmarks (trademarks, used only to name the drink the shop sells).
  coke: 'logo-coke',
  diet_coke: 'logo-diet-coke',
  sprite: 'logo-sprite',
  // Owner, 2026-11-14: "Barq's root beer, Fanta orange".
  root_beer: 'logo-barqs',
  orange: 'logo-fanta',
  // Kept drawn: crust, wing style and no dressing are not ingredients with a photo of their
  // own, and beef, green onion, spinach and black beans are leaving the menu (wave 17, w57).
  crust_regular: null,
  crust_pan: null,
  wings_regular: null,
  wings_no_sauce: null,
  wings_sauce_on_side: null,
  no_dressing: null,
  beef: null,
  green_onion: null,
  spinach: null,
  black_beans: null,
};

type Keywords = readonly (readonly [RegExp, string])[];

/** Name keywords for an item the id map does not know (first match wins). */
const ITEM_KEYWORDS: Keywords = [
  [/create your own|cheese pizza|build your own/, 'site-create-your-own'],
  [/all meat/, 'site-all-meat-combo'],
  [/vegetarian/, 'site-vegetarian-combo'],
  [/veggie/, 'site-veggie-delight'],
  [/italian delight/, 'site-italian-delight'],
  [/chicken delight/, 'site-chicken-delight'],
  [/pesto lover/, 'site-pesto-lovers-delight'],
  [/bacon supreme/, 'site-bacon-supreme'],
  [/mexican/, 'site-mexican-combo'],
  [/bbq|barbecue/, 'site-bbq-chicken'],
  [/hawaiian/, 'owner-hawaiian'],
  [/combination/, 'site-combination'],
  [/wing/, 'site-buffalo-wings'],
  [/twist/, 'site-garlic-twists'],
  [/garlic bread.*cheese/, 'site-garlic-bread-cheese'],
  [/garlic bread/, 'site-garlic-bread'],
  [/bread ?stick/, 'site-bread-sticks'],
  [/sandwich/, 'site-oven-baked-sandwich'],
  [/salad/, 'site-to-go-salad'],
  [/fountain/, 'fountain-soda'],
  [/bottle/, 'bottled-soda'],
];

/** Name keywords for a modifier the id map does not know (first match wins). */
const MODIFIER_KEYWORDS: Keywords = [
  [/diet coke/, 'logo-diet-coke'],
  [/\bcoke\b|coca.?cola/, 'logo-coke'],
  [/sprite/, 'logo-sprite'],
  [/barq/, 'logo-barqs'],
  [/fanta/, 'logo-fanta'],
  // A root beer or orange with no brand in its name: the plain glass.
  [/root beer/, 'root-beer'],
  [/orange/, 'orange-soda'],
  [/pesto/, 'pesto-sauce'],
  [/creamy|alfredo|white sauce/, 'creamy-sauce'],
  [/bbq|barbecue/, 'bbq-sauce'],
  [/sauce/, 'tomato-sauce'],
  [/ranch/, 'ranch'],
  [/thousand/, 'thousand-island'],
  [/italian/, 'italian-dressing'],
  [/blue cheese/, 'blue-cheese-dressing'],
  [/cream cheese/, 'cream-cheese'],
  [/american/, 'american-cheese-slice'],
  [/swiss/, 'swiss-cheese'],
  [/cheese|mozzarella/, 'mozzarella'],
  [/pepperoni/, 'pepperoni'],
  [/pastrami/, 'pastrami'],
  [/turkey/, 'turkey'],
  [/salami/, 'salami'],
  [/linguica|linguiça/, 'linguica'],
  [/chorizo/, 'chorizo'],
  [/sausage/, 'sausage'],
  [/\bham\b/, 'ham'],
  [/bacon/, 'bacon'],
  [/chicken/, 'chicken'],
  [/anchov/, 'anchovies'],
  [/mushroom/, 'mushroom'],
  [/bell pepper|green pepper/, 'bell-pepper'],
  [/olive/, 'black-olives'],
  [/red onion/, 'red-onion'],
  [/onion/, 'white-onion'],
  [/jalape/, 'jalapeno'],
  [/artichoke/, 'artichoke-hearts'],
  [/pineapple/, 'pineapple'],
  [/zucchini/, 'zucchini'],
  [/garlic/, 'garlic'],
  [/seasoning|oregano/, 'seasoning'],
  [/strawberr/, 'strawberries'],
  [/tomato/, 'tomatoes'],
  [/lettuce/, 'lettuce'],
  [/mayo/, 'mayonnaise'],
  [/mustard/, 'mustard'],
  [/chips/, 'chips'],
  [/salad/, 'site-to-go-salad'],
];

export type PhotoTarget = 'item' | 'modifier';

/**
 * A sandwich add-on ("sw_add_…", wave 18): its name is just the meat ("Ham"), so the id says
 * it is an addition, shown with the Extra tiles' green plus.
 */
export function isAddOnId(id: string): boolean {
  return id.startsWith('sw_add_');
}

function byKey(key: string | undefined): Photo | undefined {
  return key === undefined ? undefined : PHOTO_FILES[key];
}

/**
 * The bundled picture for a menu entry: by id first, then by a keyword in its name.
 * Undefined when there is none (the caller then draws one).
 */
export function photoFor(target: PhotoTarget, id: string, name: string): Photo | undefined {
  const ids = target === 'item' ? ITEM_PHOTOS : MODIFIER_PHOTOS;
  // An id the map knows is decided: its picture, or null for the drawing.
  if (Object.hasOwn(ids, id)) return byKey(ids[id] ?? undefined);
  const n = name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const keywords = target === 'item' ? ITEM_KEYWORDS : MODIFIER_KEYWORDS;
  return byKey(keywords.find(([pattern]) => pattern.test(n))?.[1]);
}
