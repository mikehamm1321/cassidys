# Menu template — how to fill in the CSV files

These ten spreadsheet files describe a menu in a form the new system can load. The rows already in them are a **made-up example pizzeria** so you can see what each column looks like. They are not Cassidy's items or prices. Replace them with your real menu.

## How to work with these files

- Open each file in **Excel** or **Google Sheets** (File → Open, or File → Import in Sheets). Edit the rows. When you're done, save or export as **CSV** (Excel: "CSV UTF-8 (Comma delimited)"; Sheets: File → Download → Comma Separated Values). Keep the same file name.
- Keep the first row (the column names) exactly as it is.
- Do not add, remove or rename columns. If something doesn't fit, write a note in `../OWNER_QUESTIONNAIRE.md` or tell us, and we'll adjust the template.
- You don't have to do it all yourself. If you hand us a paper menu, a photo of the menu board, or a SelbySoft printout, we will fill these in and ask you to check them.

## Rules that apply to every file

| Rule | What it means | Example |
|---|---|---|
| IDs are `lowercase_with_underscores` | Letters a–z, numbers, underscores. No spaces, capitals or punctuation. | `pizza_cheese`, `wings_bone_in`, `6pc` |
| IDs must be unique within their file | Two rows can't share the same id (except where a file has one row per size — see each file). | |
| IDs must match across files | An `item_id` used in `sizes.csv` must exist in `items.csv`, and so on. | |
| Money is dollars with 2 decimals | No `$` sign. | `15.99`, `3.00`, `0.50` |
| Yes/No flags are `Y` or `N` | Nothing else. | |
| Lists use semicolons | Several values in one cell, separated by `;` with no spaces. | `pepperoni;sausage;mushroom` |
| Times are 24-hour `HH:MM` | | `11:00`, `21:30`, `23:00` |
| Dates are `YYYY-MM-DD` | | `2026-12-31` |
| Days are three-letter codes | `MON TUE WED THU FRI SAT SUN`, or `ALL`. | `MON;TUE;WED` |
| Blank means "none" or "not applicable" | A blank price means free. A blank limit means no limit. | |
| Text with commas goes in double quotes | Excel and Sheets do this for you automatically. | `"Pepperoni, sausage, mushroom"` |
| `active` | `Y` = on the menu. `N` = keep the row (for history) but don't sell it. Use the 86 button in the POS for "out today", not this column. | |

## Which files are required

| File | Required? | Notes |
|---|---|---|
| `categories.csv` | Required | |
| `items.csv` | Required | |
| `sizes.csv` | Required | Every item needs at least one row here, except specialty pizzas (their prices are in `specialties.csv`). |
| `modifier_groups.csv` | Required if you sell pizza | Crust, sauce, toppings... |
| `modifiers.csv` | Required if you sell pizza | The individual choices in each group. |
| `specialties.csv` | Optional | Only if you have named pizzas with fixed recipes. |
| `combos.csv` | Optional | Only if you sell bundles. |
| `coupons.csv` | Optional | Only if you run coupons or time-limited specials. |
| `hours.csv` | Required | |
| `delivery_zones.csv` | Required if you deliver | |

---

## categories.csv — the big buttons on the left of the order screen

| Column | What to put | Example |
|---|---|---|
| `category_id` | Unique id for the category. | `pizzas` |
| `name` | What staff see on the button. | `Specialty Pizzas` |
| `sort_order` | Order of the buttons, 1 = first. | `2` |
| `kitchen_station` | Where items in this category are made, in your own words for now ("Make line", "Fryer", "Counter"). We'll turn this into printer routing later (see Q-16). | `Make line` |
| `active` | `Y` or `N`. | `Y` |

## items.csv — everything you sell

| Column | What to put | Example |
|---|---|---|
| `item_id` | Unique id for the item. For specialty pizzas, this same id is used in `specialties.csv`. | `pizza_cheese` |
| `category_id` | Which category it lives in (from `categories.csv`). | `pizzas` |
| `name` | Name on the button and the receipt. | `Build Your Own Pizza` |
| `description` | Short description for online ordering and the phone agent. Can be blank. | `Red sauce and mozzarella.` |
| `tax_category` | One of: `PREPARED_FOOD` (hot food, salads, anything you make), `BEVERAGE` (bottled and fountain drinks), `MERCHANDISE` (shirts, sauces to go), `NON_TAXABLE`. Different categories can have different tax rates (see Q-01). | `PREPARED_FOOD` |
| `has_sizes` | `Y` if the customer picks a size (Small/Large, 6pc/12pc). `N` if there's only one. Items with `N` still need one row in `sizes.csv` with `size_id` = `regular` so the price has a home. | `Y` |
| `active` | `Y` or `N`. | `Y` |

## sizes.csv — sizes and base prices

One row per item per size. Base price is the price **before** any toppings or options.

| Column | What to put | Example |
|---|---|---|
| `item_id` | The item (from `items.csv`). | `pizza_cheese` |
| `size_id` | Short id for the size. Use the same ids across all pizzas (`small`, `medium`, `large`, `xlarge`) because topping prices in `modifiers.csv` are listed by these names. Use `regular` for one-size items. | `large` |
| `size_name` | What staff and customers see. | `Large 14 in` |
| `base_price` | Dollars, 2 decimals. | `15.99` |
| `sort_order` | Order of the size buttons, 1 = first. | `3` |

Specialty pizzas: do **not** list them here. Their price per size goes in `specialties.csv`.

## modifier_groups.csv — the groups of choices on an item (crust, sauce, toppings...)

| Column | What to put | Example |
|---|---|---|
| `group_id` | Unique id for the group. | `toppings` |
| `name` | Heading staff see. | `Toppings` |
| `min_select` | Fewest choices the customer must make. `1` means "must pick one" (crust). `0` means optional. | `1` |
| `max_select` | Most choices allowed. `1` means "pick exactly one". Blank means no limit (toppings). | `1` |
| `default_modifier_id` | The choice that's already selected when the item is added (from `modifiers.csv`). Blank if nothing is pre-selected. | `crust_original` |
| `applies_to` | Which items or whole categories get this group, semicolon list. Can mix item ids and category ids. | `pizzas;specialty_pizzas` |

## modifiers.csv — the individual choices, with topping prices by size

| Column | What to put | Example |
|---|---|---|
| `group_id` | Which group this choice belongs to (from `modifier_groups.csv`). | `toppings` |
| `modifier_id` | Unique id for the choice. | `pepperoni` |
| `name` | What prints on the ticket and receipt. | `Pepperoni` |
| `price_small` | Price when added to a **whole** small pizza. Blank = free. | `1.50` |
| `price_medium` | Same, medium. | `1.75` |
| `price_large` | Same, large. | `2.00` |
| `price_xlarge` | Same, X-large. | `2.50` |
| `allows_portions` | `Y` if it can go on the left half or right half only (pizza toppings). `N` for things like crust or wing sauce. Half-portion price follows your answer to Q-02. | `Y` |
| `allows_extra` | `Y` if staff can choose Extra / Light / Double for it. | `Y` |
| `counts_as_topping` | `Y` if it counts toward "N-topping" deals like "Large 3-topping $19.99". Cheese usually `Y`, crust and sauce `N`. See Q-04. | `Y` |
| `tier` | Price group for swap rules on specialty pizzas: `A` = regular, `B` = premium, `C` = top-tier. Blank for non-toppings. A swap is free when the new topping's tier is the same or lower (see Q-04). | `A` |
| `active` | `Y` or `N`. | `Y` |

Notes:
- For non-pizza items (wings, salads) the price columns still mean "by size": put the 6-piece price under `price_small` and the 12-piece under `price_medium`, or leave them blank if the choice is free. Tell us if this is confusing and we'll add named columns.
- Removing something ("NO onion") is never a row here; the POS offers "No" on any included ingredient for free.
- Cheese is already on every pizza. The `cheese` row exists so staff can ring "extra cheese" (charged) or "no cheese" (free).

## specialties.csv — named pizzas with a fixed recipe

One row per specialty per size. The `specialty_id` must match an `item_id` in `items.csv` (that row gives it a category, description and tax category).

| Column | What to put | Example |
|---|---|---|
| `specialty_id` | Same as the `item_id` in `items.csv`. | `pizza_combination` |
| `name` | Name on the button. | `Combination` |
| `size_id` | One of your pizza size ids. | `large` |
| `price` | Full price for that size with all included toppings. | `21.49` |
| `included_modifiers` | The toppings that come on it, semicolon list of ids from `modifiers.csv`. Staff can remove any of these for free; swapping follows Q-04. | `pepperoni;sausage;mushroom;onion;black_olive;bell_pepper` |

## combos.csv — bundles sold at one price

| Column | What to put | Example |
|---|---|---|
| `combo_id` | Unique id. | `combo_family_night` |
| `name` | Name on the button. | `Family Night` |
| `price` | Bundle price. | `29.99` |
| `slot_1_options` | What can fill the first slot: item ids or category ids, semicolon list. | `pizza_cheese` |
| `slot_2_options` | Second slot. Blank if the combo has only one slot. | `breadsticks;wings_bone_in` |
| `slot_3_options` | Third slot. Blank if none. More than three slots? Tell us. | `soda_2l` |
| `upgrade_rules` | Plain-language rules: which size is included, how many toppings are included, what an upgrade costs, any day/time limits. We turn this into settings and confirm with you. | `Large only, 1 topping included, specialty +3.00` |

## coupons.csv — coupons and time-limited specials

| Column | What to put | Example |
|---|---|---|
| `coupon_code` | The code staff type or the customer says. CAPITALS, no spaces. | `SAVE5` |
| `description` | What it does, in words. Prints on the receipt. | `$5 off any order of $25 or more` |
| `type` | One of: `PERCENT` (percent off), `FIXED` (dollars off), `BOGO` (buy one get one: the cheaper eligible item is `value`% off; `100` = free), `FIXED_PRICE_SET` (a set of items for one price), `FREE_DELIVERY`, `FREE_ITEM` (one item free; the item goes in `applies_to`). | `FIXED` |
| `value` | Percent for `PERCENT` and `BOGO` (`10` = 10%), dollars for `FIXED` and `FIXED_PRICE_SET`. Blank for `FREE_DELIVERY` and `FREE_ITEM`. | `5.00` |
| `applies_to` | Which items or categories the coupon works on (semicolon list). Blank = the whole order. For `FIXED_PRICE_SET`, the items in the set. For `FREE_ITEM`, the free item. | `pizzas;specialty_pizzas` |
| `excludes` | Items or categories it never applies to. | `specialty_pizzas` |
| `min_subtotal` | Smallest order (before tax and fees) that qualifies. Blank = no minimum. | `25.00` |
| `channels` | Where it can be used: `COUNTER`, `PHONE` (staff taking a call), `WEB` (online ordering), `AI_PHONE` (the phone agent). Semicolon list. | `COUNTER;PHONE;WEB;AI_PHONE` |
| `days` | Days it works: three-letter codes or `ALL`. | `MON;TUE;WED;THU;FRI` |
| `start_time` / `end_time` | Time window, 24-hour. Blank = all day. | `11:00` / `14:00` |
| `start_date` / `end_date` | First and last day it's valid. Blank = no limit. | `2026-01-01` / `2026-12-31` |
| `stackable` | `Y` if it can be used on the same order as another coupon. Default rule until you answer Q-05: only one `N` coupon per order, and no item is discounted twice. | `N` |
| `active` | `Y` or `N`. | `Y` |

## hours.csv — when you take orders

One row per day of the week. Leave `open` and `close` blank on days you're closed. If you close after midnight, write the real time (`01:00`) and we'll handle the day rollover (see Q-14).

| Column | What to put | Example |
|---|---|---|
| `day` | `MON` … `SUN`. | `FRI` |
| `open` | Opening time. | `11:00` |
| `close` | Last order time. | `23:00` |

If pickup and delivery hours differ, or the phone agent takes orders on different hours, tell us and we'll add columns.

## delivery_zones.csv — where you deliver and what it costs

| Column | What to put | Example |
|---|---|---|
| `zone_id` | Unique id. | `zone_1` |
| `name` | What staff see when choosing a zone. | `In town` |
| `fee` | Delivery fee for this zone. | `3.00` |
| `minimum_order` | Smallest order (before tax and fees) you'll deliver here. | `15.00` |
| `description` | Streets, neighborhoods, radius, landmarks, cut-off times. As detailed as you like; a photo of your zone map is also welcome in `../screenshots/`. | `Within about 2 miles...` |

Whether the delivery fee is taxed is a yes/no answer in the questionnaire (Q-06), not a column here.

---

## Things the template can't express yet (tell us if you need them)

- Toppings in thirds or quarters (Q-02).
- Different prices for the same item online vs at the counter.
- Combos with more than three slots.
- Different hours for pickup, delivery and the phone agent.
- Topping prices that depend on the crust (for example, stuffed crust changes topping prices).
