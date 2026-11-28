# Recipe ounces on the kitchen ticket (Q-67 item 4)

The kitchen ticket shows how many ounces of each ingredient go on a pizza, from the owner's
recipe file `docs/discovery/recipe-database-2026-11-11.csv`.

## Loading

`pnpm hub:setup recipes --file <csv>` reads the published menu, matches the file to it and
replaces the location's rows in table `recipe_portions` in one transaction (location, recipe key,
ingredient key, size key, position, thousandths of an ounce). Only pizza, ingredient and the five
ounce columns (XL, L, M, S, P) are read; the cost columns are never read or stored. A blank size
means the item has no such size. Recipe key is a menu item id, or `byo`; ingredient key is a menu
modifier id where one matches, else the plain name from the file (Dough, Pizza Sauce, Cheese).
Single-size items (sandwiches, Bread Sticks) store their one amount as size `regular`.

Names that differ from the menu are matched only through the table in
`packages/database/src/production/recipe-names.ts`; anything else must match exactly. Unmatched
rows are skipped and listed by name, never guessed.

Pan crust is a crust choice, not a size. Owner, 2026-11-28: "pan gets its own weight". A topping
added to a pan pizza (the line has `crust_pan`) takes its amount from the recipe `byo_pan` when
that has one for the size, else from `byo`. The base (dough, sauce, cheese) of a pan pizza still
comes from `byo`, and a specialty's own recipe amounts are the same on pan.

## The ingredient list (Q-115, 2026-11-28)

`pnpm hub:setup ingredients --file docs/discovery/ingredient-list-2026-11-28.csv` reads the
owner's SP-1 ingredient export and sets the build-your-own weights it gives: `standard_quantity`
is the whole-pizza weight (Large pepperoni 4 oz; `additional_quantity` is not read), "Unit" and
"OZ" are both ounces, a `... PAN` size group goes to `byo_pan`, the others to `byo`. Heart-shaped
rows are skipped (the menu sells none), as are inactive rows and weights of 0. Without `--apply`
it only lists what would change; with it, each changed recipe is saved through the same audited,
version-checked path as the back office. Only the listed toppings and sizes change: the base and
every other row stay. A row it cannot read or match stops the whole load. In the back office the
pan weights are the recipe "Build your own, pan crust".

**Loading the file again replaces every row of the location, including amounts edited in the
back office.** Edit on the screen after the last load, or not at all.

## Editing in the back office (wave 15)

Editor → **Recipes** (and **Edit amounts** next to the specialty recipe chips in Items &
sizes) edits one recipe at a time. The rows are saved straight to `recipe_portions`; they are
not part of the menu draft and need no publish. The next kitchen ticket uses them.

- `GET /v1/admin/recipes` (MENU_VIEW): `{ recipes: [{ recipeKey, version, rows }] }`.
- `PUT /v1/admin/recipes/:recipeKey` (MENU_EDIT, Idempotency-Key): body
  `{ expectedVersion, ingredients: [{ ingredientKey, amounts: { <sizeKey>: milliOunces } }] }`
  in display order (row order becomes `position`). It replaces that one recipe's rows in one
  transaction and answers the recipe as stored. An empty `ingredients` list removes the
  recipe's amounts. Contract: `packages/contracts/src/recipe-admin.ts`, strict.
- Amounts are integers 1 to 999,000 (thousandths of an ounce). A blank size is absent; each
  ingredient needs at least one size.
- **Version.** A SHA-256 of the recipe's stored rows (recipe key, then each row's ingredient,
  size, position and amount in a fixed order); a recipe with no rows has
  `EMPTY_RECIPE_VERSION` (64 zeros). No column or migration. The save takes a per-recipe
  advisory lock (`recipe:<location>:<recipeKey>`) in its transaction, then compares the
  version: a stale one is 409 `RECIPE_VERSION_CONFLICT`, so of two saves from the same version
  exactly one wins.
- **Checks** against the latest published menu (422 `RECIPE_INVALID`, each problem naming the
  row): the recipe is `byo` or an item on the menu; each size is one of that item's sizes
  (`regular` for a single-size item, any pizza size for `byo`); each ingredient is a modifier
  id on the menu or a base name of letters, digits and spaces (at most 60 characters); no
  ingredient twice (capitals ignored). No published menu: 409 `MENU_NOT_PUBLISHED`.
- **Audit.** Each save writes `RECIPE_AMOUNTS_SAVED` (target `recipe`, the recipe key) with the
  number of ingredients before and after and both versions.
- **Screen.** Ounces are typed as `3`, `.75`, `10.5` (up to three decimals) and read digit by
  digit into thousandths, never through floating point. They show without trailing zeros; an
  amount from the file with three decimals (0.375) shows all three so it saves back unchanged.
  A size the item does not have has no box; stored amounts for such a size are named and
  dropped on the next save. Notes (never automatic changes) flag a specialty-recipe topping
  with no amounts (with **Add row**) and amounts for a topping the recipe does not include.
  Leaving the section or the recipe with unsaved amounts asks first.

## Printing

`routing.ts` looks the amounts up when it builds the kitchen order and attaches them to each
pizza line (`amounts`); `kitchenTicket` only formats. With no recipe data the ticket is
unchanged. The layout copies the owner's SelbySoft SP-1 tag (2026-11-11).

- The amount comes first in a fixed column, then the name in capitals. The column is 6
  characters, right-aligned, then one space: nearest 0.05 oz as two decimals, no leading zero,
  no "oz" (`6.00`, `.75`, `10.50`). An ingredient with no amount keeps the column blank.
  A pizza topping the customer added that has no weight for its size in the recipe file
  prints `?` in the column, never a blank (owner's note 10, 2026-11-25), so a missing
  weight is seen and filled in.
- Dough and Pizza Sauce rows are left out (`LEFT_OFF_THE_TAG` in `kitchen.ts`: the makers know
  the base by the size). Cheese and every other row, including a non-standard sauce, print.
- A specialty prints its recipe under the item line, indented two spaces. A build-your-own
  pizza prints its base (so, with Dough and Pizza Sauce left out, its cheese).
- A split pizza prints one group per part: a bold heading (`1st Half:`, `1st Third:`,
  `1st Quarter:`), the part's pizza name in capitals, its recipe at its share of the whole
  amount, then that part's own changes. Changes on the whole pizza go in a last `Whole pizza:`
  group. `KitchenLineAmounts.sections` carries each part's portion and pizza name.
- An added topping prints the build-your-own amount for the size, the pan one on a pan pizza
  (or the pizza's own amount if it is in the recipe).
- Extra is 1.5 times, light is half, double is twice (`EXTRA_PERCENT`, `LIGHT_PERCENT`,
  `DOUBLE_PERCENT` in `packages/contracts/src/recipe-portions.ts`). **Owner to confirm (Q-67).**
  Extra, light and double of a recipe ingredient replace its recipe line.
- A removed ingredient (and what a substitution replaces) leaves the recipe list; the NO line
  prints in its group bold and inverted, with a blank amount column, in the same words as before.
- Changes use the same amount column and the same emphasis as before. Inside a headed group they
  have no `LEFT:` prefix. On a whole pizza a change on one half keeps its portion prefix; a
  change on the whole pizza has none.
- Long names wrap onto lines indented under the name column; no line passes the printer's
  columns (42 or 48).
- A line with no amounts prints exactly as before. The advance (wall) ticket and the kitchen
  screen do not show amounts in this wave.

## Items that are not pizzas (V-4, owner 2026-11-23)

"The kitchen ticket needs to print the ingredients with their recipe weights … (excluding
salads)." `itemKitchenAmounts` (`recipe-portions.ts`) builds the same `amounts` for a sandwich,
garlic twists, bread sticks or garlic bread; `routing.ts` uses it when `kitchenAmounts` (pizzas
only) has none. The ticket prints them in the pizza's layout: the recipe, then the changes.

- Every row of the item's own recipe for its size, in file order; Dough is left off as on the
  pizza tag. Never the build-your-own amounts.
- A removed ingredient leaves the list and its NO line prints bold and inverted. Removals whose
  menu id is not the row's key are listed in `RECIPE_MODIFIER_INGREDIENTS` (`recipe-names.ts`:
  Lettuce is the file's Iceberg Lettuce, Tomato is `tomatoes`).
- A pick-one choice (cheese, chips or salad) is never in the list: it prints its row's amount on
  the cashier's pick (American, Chips), or a blank amount column (Swiss, side salad, dressing).
  `RECIPE_CHOICE_INGREDIENTS` names American and Chips for the five meat sandwiches.
- An add prints its row's amount in this item's recipe, else a blank amount column. Extra
  meat on one of the five meat sandwiches is 1.5 oz, not the sandwich's own 4 oz again
  (owner's note 10, 2026-11-25; `SANDWICH_EXTRA_MEAT` in `recipe-names.ts`).
- None for salads (`NO_RECIPE_AMOUNTS`: item `salad`, category `salads`), or an item in parts.
  No rows, or anything that cannot be read: the line prints as before.
- 2x of an item prints the recipe for one, as a pizza does.

**No WHOLE on an item that is not split.** An option prints its portion word (`LEFT:`,
`WHOLE:` …) only when one of the item's options sits on a part; otherwise just the option
(`Swiss cheese`, `NO LETTUCE`). Kitchen tickets, the wall ticket, the driver's receipt and the
customer's receipt alike. Split pizzas print exactly as before.

Sample (42 columns, half Combination, half Italian Delight; no mushroom on the first half, extra
bacon added on the second):

```
1x Large Half Combo / Half Italian
 1st Half:
  COMBINATION
    3.00 CHEESE
    5.00 PEPPERONI
         NO MUSHROOM
 2nd Half:
  ITALIAN DELIGHT
    3.00 CHEESE
    1.25 CHICKEN
    1.50 BACON
```
