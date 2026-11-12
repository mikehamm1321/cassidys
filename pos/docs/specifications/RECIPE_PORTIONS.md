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

Pan crust is a crust choice, not a size, so a pan pizza uses the ounces of its regular size.

## Printing

`routing.ts` looks the amounts up when it builds the kitchen order and attaches them to each
pizza line (`amounts`); `kitchenTicket` only formats. With no recipe data the ticket is
unchanged.

- A specialty prints its recipe (dough, sauce, cheese and toppings) with the amount at the
  right, e.g. `Pepperoni            1.5 oz`. A build-your-own pizza prints its base (dough, sauce,
  cheese).
- An added topping prints the build-your-own amount for the size (or the pizza's own amount if
  it is in the recipe).
- A half prints its recipe under LEFT or RIGHT at half the whole-pizza amount; thirds and
  quarters likewise.
- Extra is 1.5 times, light is half, double is twice (`EXTRA_PERCENT`, `LIGHT_PERCENT`,
  `DOUBLE_PERCENT` in `packages/contracts/src/recipe-portions.ts`). **Owner to confirm (Q-67).**
  Extra, light and double of a recipe ingredient replace its recipe line.
- A removed ingredient (and what a substitution replaces) leaves the recipe list; the NO line
  prints as before, bold and inverted, with no amount.
- Amounts are rounded to the nearest 0.05 oz (`1.5 oz`, `0.75 oz`, `12 oz`). Names wrap at the
  printer's columns; the amount ends the last line.
- The advance (wall) ticket and the kitchen screen do not show amounts in this wave.
