# Menu & Pricing Specification — TEMPLATE

> **Status: PARTLY REAL.** Since 2026-11-07 the owner's menu and pricing rules (`docs/discovery/CASSIDYS_MENU_AND_PRICING.md`) are the source for §1–§5, §10 and the free-ranch rule; the engine's real menu lives in `packages/testing/src/menu/cassidys-menu.ts` and 37 golden fixtures are verified against the document. Combos, coupons conditions, delivery, hours and the TO CONFIRM items (Q-26…Q-30) are still placeholders.
> Every price, rate and policy in this document is either a **default** (labeled with the open question it depends on, `Q-xx`) or an **example from the fake template menu** in `docs/discovery/menu-template/`. **Apart from the owner-sourced parts named in the status line above, nothing here is Cassidy's real menu or real policy.** Real policy is a human gate (H-MONEY-POLICY) and needs the owner's sign-off.
>
> Source of truth for the engine rules: `docs/BLUEPRINT.md` §9. Source of truth for open decisions: `docs/OPEN_QUESTIONS.md`. Where this document and the blueprint disagree, the blueprint wins; file the disagreement as an issue.

How to read this document: each section states the rule the pricing engine will follow, the default we use until the owner decides, and how the rule is expressed in the menu CSV files. All money inside the engine is **integer cents** (so $15.99 is stored as `1599`); the CSVs use dollars only because people fill them in.

---

## 1. Menu structure

**Rule.** The menu is a tree: `Category → Item → Size`. Each item belongs to exactly one category. Each size of an item has its own base price. Modifier groups (crust, sauce, toppings, bake, wing sauce...) are attached to items or whole categories, each with a minimum and maximum number of selections and an optional default.

**Groups asked only sometimes (wave 17).** A modifier group may carry `requiresModifierIds`: it is asked only when the line already has at least one of those choices, each of which belongs to some other group (never to the group itself). When the condition is not met the group is not required (no `REQUIRED_GROUP_MISSING`), its defaults are neither priced nor printed, and a pick from it is refused with `GROUP_NOT_APPLICABLE` (path to the pick, `groupId`, the trigger ids as suggestions). When it is met, `minSelect` and `maxSelect` apply as usual. What counts as chosen: every explicit pick on the line (or section), plus the defaults still in force of groups without a condition. Every client decides with the one helper `groupApplies(group, selectedModifierIds)` from `@cassidys/contracts`. A menu without the field behaves exactly as before. Cassidy's: the sandwiches' Dressing (`sandwich_salad_dressing`, forced, one) is asked only with `side_salad`.

**What an item comes with (wave 19).** A non-pizza item's included ingredients are the defaults of an optional group whose every choice is a default (Cassidy's `sandwich_comes_with` on the five meat sandwiches: lettuce, tomato, mayo, mustard, free, `allowsExtra: false`, `printDefault: false`). No engine change: untouched defaults are priced as `INCLUDED` components (0 here) and, with `printDefault: false`, never printed; a `REMOVE` of a default is free (no credit; `removalCreditCents` applies only to a pizza recipe) and prints `NO MAYO`. Clients send only the removals (the POS decides such a group with `isComesWith`). `recipe.includedModifierIds` stays for pizzas only.

**Published versions.** The menu is edited as a draft and then **published**. An order records the `menu_version_id` it was priced against; editing the draft never changes an open order (BLUEPRINT §9.9).

**86 (out of stock).** An item can be marked out for the day from any terminal. 86'd items cannot be added (error `ITEM_UNAVAILABLE`); the online store and phone agent see the same flag.

**In the CSV.** `categories.csv`, `items.csv`, `sizes.csv`, `modifier_groups.csv`, `modifiers.csv`. Each item has a `tax_category` (see §10). Routing to kitchen stations is free text (`kitchen_station`) in M0 and becomes structured printer routing in M4 (Q-16).

**Open:** Q-16 (stations).

---

## 2. Sizes & base prices

**Rule.** Line base price = the size's price from the **active price book** for the location and the current time (§9.2 step 2, §9.9). For an item with no sizes, the single `regular` size carries the price.

**Default.** One price book per location; no channel differences (web price = counter price) unless configured.

**In the CSV.** `sizes.csv` (`base_price`); specialty pizza prices per size live in `specialties.csv` (`price`). Pizza size ids (`small`, `medium`, `large`, `xlarge`) are shared across all pizzas because topping prices are listed by those ids.

**Example (fake menu).** Build Your Own: small 1099, medium 1399, large 1599, xlarge 1899. Combination: large 2149.

---

## 3. Toppings: portions and actions

### 3.1 Portions

**Rule (Cassidy's, Q-02 answered).** A pizza topping has a placement: `WHOLE`, a half (`LEFT`/`RIGHT`), a third (`T1..T3`) or a quarter (`Q1..Q4`). Cassidy's sells all of them (`portionModes`), one split style per pizza (§5).

**Portion price.** Policy `partialToppingPricing`:

| Policy | A topping on a half / third / quarter costs | Used by |
|---|---|---|
| `FLAT_HALF` (**default, Cassidy's**) | whole-pizza add-on × `halfPortionFactor` (½), whatever the section size: Large 310 → 155 on a half, a third or a quarter | `docs/discovery/CASSIDYS_MENU_AND_PRICING.md` §3.6 rule 2 |
| `BY_FRACTION` | scales from the half: ½ → ¼ for a quarter, ⅓ for a third (full price per half gives ½ per quarter) | other operators |

Rounded half-up to the cent. Example: pepperoni on a Large is 310; on the left half, a third or a quarter, 155.

### 3.2 Actions

| Action | Prints as | Price (default) | Counts toward "N-topping" (default) | Open question |
|---|---|---|---|---|
| `ADD` | `Pepperoni` | 1 × portion price | 1 | |
| `REMOVE` | `NO Onion` | 0 | 0 | Credit for removal: none (Q-04) |
| `LIGHT` | `LIGHT Onion` | same as `ADD` (config `lightPriceFactor`, default 1.0) | 1 | |
| `EXTRA` | `EXTRA Cheese` | `ADD` price + 1 more portion price | 1 (config) | Q-04 |
| `DOUBLE` | `DOUBLE Pepperoni` | 2 × portion price | **2** (default) | Q-04 |
| `SUBSTITUTE` | `SUB Mushroom for Olive` | see §4 | per §4 | Q-04 |
| `ON_SIDE` | `Ranch ON SIDE` | same as `ADD` | 0 | |

**N-topping pricing** ("Large 3-topping $19.99") is a configurable counting strategy (`toppingCountStrategy`), decided by Q-04. Only modifiers with `counts_as_topping = Y` are counted.

**In the CSV.** `modifiers.csv`: `price_small … price_xlarge` (whole-pizza prices), `allows_portions`, `allows_extra`, `counts_as_topping`.

---

## 4. Specialty pizzas and substitution credit

**Rule.** A specialty has a recipe of included toppings and a price per size that already covers the recipe (§9.4).

| Situation | Default | Open question |
|---|---|---|
| Remove an included topping | No credit. Prints `NO X`. | Q-04 |
| Substitute an included topping for one of the **same or lower tier** | Free 1-for-1 swap. Prints `SUB Y for X`. | Q-04 |
| Substitute for a **higher tier** topping | **Conservative placeholder:** charge the new topping at its full portion price and give no credit for the removed one (consistent with "no removal credit"). The blueprint does not state this case; the owner may prefer "charge the difference". | Q-04 |
| Add a topping not in the recipe | Normal topping price (§3). | |
| `EXTRA` on an included topping | One portion price (the included portion is free, the extra is charged). | |
| `LIGHT` on an included topping | 0. | |

**Tiers.** `A` regular, `B` premium, `C` top. Set per topping in `modifiers.csv` (`tier`).

**In the CSV.** `specialties.csv` (`specialty_id` = the item's `item_id`, `size_id`, `price`, `included_modifiers`).

---

## 5. Split pizzas: halves, thirds and quarters (ADR-0011)

**Rule (Cassidy's, Q-03 answered).** Any pizza, specialty or size can be split into halves, thirds or quarters (`sectionStyles`); one style per pizza; **Personal pizzas are never split** (`variant.allowsSections: false`). Each section is a pizza of the line's size with its own toppings; toppings on the line itself cover the whole pizza.

**Price under `splitPricing: MAX_SECTION` (default):**

1. Price each section as if it were a whole pizza of that size: its specialty price, or the cheese price for a plain or build-your-own section.
2. Add that section's toppings at the partial-topping price (§3.1: half the add-on).
3. The pizza costs **its dearest section**. A topping added to a **specialty** section always costs its partial price, whichever section is the dearest; it is not counted when the sections are compared, so adding a topping never makes the pizza cheaper. An extra of a recipe topping counts as added (one more portion). A build-your-own (or cheese) section's toppings are its build: they count toward that section's price, and on a section that is not the dearest they stay on the ticket at no charge. A specialty's swap upcharge and its own forced answer (Pesto Chicken's Bacon / No bacon) count toward that section's price like its base.
4. Toppings on the whole pizza add the full add-on price.

Owner examples (Large: cheese 21.89, add-on 3.10, Combination 34.29, Chicken Delight 34.29, Hawaiian 28.09): half Combination / half pepperoni = 34.29; half cheese / half pepperoni = 23.44; half pepperoni + mushroom / half cheese = 24.99; half Combination with extra mushroom on that half / half cheese = 35.84; thirds pepperoni / mushroom / olives = 23.44; quarter Hawaiian, rest cheese = 28.09; extra cheese whole + pepperoni on one quarter = 26.54; half Chicken Delight / half Hawaiian with bacon added to the Hawaiian half = 35.84 (34.29 + 1.55, owner's note 8). All twelve are verified fixtures `CAS-SPLIT-001…012`.

The earlier options stay selectable for other operators:

| Policy | How it prices | Open question |
|---|---|---|
| `HIGHER_HALF` | Base = the higher-priced of the two halves (specialty price for that size, or build-your-own base + its toppings). Then add half-portion charges for toppings on the other half, and for any extras on either half. | Q-03 |
| `AVERAGE` | Base = (left half price + right half price) ÷ 2, rounded half-up. Extras as above. | Q-03 |
| `SUM_OF_HALVES` | Base = (left price + right price) × half-portion factor, rounded half-up **once** (so ½A + ½A prices exactly as A), plus extras at half-portion prices. | Q-03 |

A half that is a custom build is priced as the build-your-own base for that size plus its toppings at **half-portion** prices when compared against the other half. Example 2 below walks through `HIGHER_HALF`.

**Resolved 2026-11-07.** The owner's rule is `MAX_SECTION` (above), which is *not* `HIGHER_HALF`: under the owner's rule the pepperoni on the cheaper half of a half-Combination costs nothing (34.29, not 35.84). The BLUEPRINT §21.4 fixture (2449) described the placeholder reading and is superseded by ADR-0011.

**Amended 2026-11-25 (owner's note 8).** "i added bacon to the hawaiian half of this large pizza, and the price didn't change." A topping the customer adds to a specialty section that is not the most expensive now costs its partial price (rule 3). The pepperoni half above is a build-your-own section, so it is still covered: 34.29.

## 5a. Free ranch (owner rule §5)

Not money. Reported by the engine (`quote.complimentary`), from `menu.complimentary` rules: **1 ranch for the whole order when it has any pizza, except on a delivery** (owner, 2026-11-23: a grant may name the order types it is given on, `fulfillmentTypes`; the pizza grant names pickup, dine-in and catering), plus **2 per order of 10 wings, 1 per 5 wings, 2 per large garlic twists, 1 per small**. An order without pizza gets only the appetizer ranch. The Sides category (wave 20: Ranch 0.75, Chips 1.00, Jalapeños 0.75, BBQ Sauce 0.75, Anchovies 0.75, one size each) is not in any grant: a Ranch side is paid extra ranch and earns no free one. Counts to confirm: Q-30. Verified fixtures `CAS-RANCH-001…006`.

**Which line earned it (owner, 2026-11-24).** Each free item in the quote carries `sources: [{ lineId, quantity }]`: a per-unit grant (wings, twists) counts on each line it matches, already multiplied by that line's quantity (two orders of 10 wings on one line: 4); a per-order grant (the pizza's one) counts once, on the first line it matches; a line earning from two grants is one entry. The entries are in the quote's line order and add up to `quantity`. A declined rule has `quantity` 0 and `sources: []`. The field is optional in the contract: a quote stored before 2026-11-24 has none, and a reader then has only the count.

**Where it shows (owner, 2026-11-24: "Remove from everything except the delivery receipts, they should be line items under the wings or twists, just like those other items are but without a price, tied to the wings and twist. If they want something else like marinara instead of the Ranch, the employee will have to leave a note. Only ranch added as a side should have a price.").** Only on the driver's receipt of a delivery: under the line that earned it, after that line's options and before its note, as one more option line (`  2x Ranch`), with no price and no "(FREE)". It is not in the receipt's ADD AT COUNTER block, which lists what the counter adds otherwise (salads, sides, drinks; a bought Ranch is there, and is a priced line above) and is left out when empty. A quote with no `sources` (or sources that name no line of the order or do not add up) prints as it did before: `Nx Ranch (FREE)` in that block, so a reprint of an older order loses nothing. Free items are on no other paper or screen: not the kitchen ticket or the wall ticket, the kitchen screens, the customer receipt, the Orders board's counter list, the order screen, the order-history sheet or the website's cart, and the price explanation does not mention them. No kitchen station is sent one, and a change in free items alone makes no kitchen ticket. The data stays in every quote. So the pizza's one on a pickup, dine-in or catering order is counted and shown nowhere.

**Declining** stays in the data (`cart.declinedComplimentary: ["ranch"]`, the `ComplimentaryChanged` event): the quote then says quantity 0, declined. No screen offers it since 2026-11-23; a different sauce is a note on the line.

---

## 6. Combos & specials

**Rule.** A `Combo` has slots; each slot lists eligible items or categories, included modifiers (for example, 1 topping), and upgrade charges (for example, specialty +300). When applied, the combo price **replaces** the component line prices (§9.2 step 5); upgrades and extra toppings are added on top.

**Auto-suggest.** The engine reports "these lines qualify for Combo X, saving Y"; the UI offers it with one tap. It never applies a combo silently unless the combo is configured `autoApply` (default off) (§9.6).

**Time-limited specials** (lunch special Mon–Fri 11:00–14:00) can be expressed two ways; M2-T18 picks one per special with the owner:
1. A combo whose `upgrade_rules` state the window (free text in M0; structured fields in M2).
2. A `FIXED_PRICE_SET` coupon with `days`/`start_time`/`end_time` (structured today).

**In the CSV.** `combos.csv` (`slot_1_options`…`slot_3_options`, `upgrade_rules`). Slot upgrade charges and included-topping counts are free text in M0 and need structuring in M2-T08.

**Open:** Q-05 (list of current specials).

**Cassidy's lunch specials (owner, 2026-11-14; built in wave 21).** Four combos with the
structured window (`days` MON to FRI, `startTime` 11:00, `endTime` 16:00, the end excluded,
minute precision, shop time zone), `channels` COUNTER and PHONE, `autoSuggest` false. A cart line
joins one with `CartLine.combo = { comboId, instance, slotId }`, quantity 1; every line of one
special shares an instance, and two specials are two instances. The window is checked whenever
the order is re-priced (every cart change, at submit, in the delivery preview) at
`PricingContext.comboWindowAt`, which the hub alone sets (`comboWindowAt` in @cassidys/domain;
a quote request cannot carry it): an order for later at its scheduled time; otherwise its
`createdAt` while that is the same business date (04:00 cut-off) as now; otherwise now. So a
special rung up at 15:58 is still priced as one when sent at 16:01 or changed at 16:30, but not
when the order is changed the next evening. Coupons, price rules and hours still use `at`.
The saving (covered − (price + upgrades)) is one `COMBO` adjustment
(`combo:<comboId>:<instance>`) split over the special's lines by covered amount
(largest remainder, lineId order), before coupons; those lines are never discounted again, and
an `exclusive` coupon beside a special touches only the other lines. A slot's optional `lineName`
(the lunch salad slots: "Single serving salad") is what its line is called in the combo
(`kitchen.name`: ticket, KDS, kitchen ticket and receipt); absent, the item's own name. Golden fixtures: `tests/pricing/fixtures/lunch-specials/`.

---

**What a slot covers.** A slot covers its item's base price, its recipe/default toppings, and up to `includedToppingCount` *whole-topping units*, counted exactly as §3 counts toppings: a half portion is ½ unit, `EXTRA` and `DOUBLE` count per the `extraCountsAsToppings` / `doubleCountsAsToppings` policies (a double topping on a "1-topping" slot is half covered, half charged). A partially covered topping is credited proportionally.

## 7. Coupons & stacking

**Coupon types** (§9.7): `PERCENT`, `FIXED`, `BOGO` (cheapest eligible item `value`% off), `FIXED_PRICE_SET`, `FREE_DELIVERY`, `FREE_ITEM`. Multi-item thresholds ("buy 3 get…") are a `BOGO` variant with a configured quantity; first-order-only and max-uses are rule flags added in M2 (not CSV columns yet).

**Eligibility rules:** `applies_to` / `excludes` (items or categories), `channels`, fulfillment type, `days` + `start_time`/`end_time`, `start_date`/`end_date`, `min_subtotal` (checked against the subtotal **after line deals, before order coupons**, in cents).

**Stacking — default until Q-05 is answered:**
1. Any number of **line-level automatic deals** (lunch set, BOGO) may apply.
2. At most **one order-level coupon** (`stackable = N`). A second order-level coupon returns `COUPON_STACKING` ("one coupon per order"); `COUPON_NOT_ELIGIBLE` is for a code that applies to nothing in the cart.
3. **No line is discounted twice.** An order-level coupon is allocated only across lines that have not already received a line deal.
4. Coupons marked `stackable = Y` may combine with one `N` coupon.

**Allocating an order-level discount across lines** (needed for per-category tax in §10): split in proportion to each eligible line's extended price, round each share half-up to the cent, and distribute remainder cents by largest remainder so the shares sum exactly to the discount. **Ties** (equal remainders, equal unit prices in `BOGO` / `FREE_ITEM` / `FIXED_PRICE_SET`) break by `lineId`, never by position, so a cart quotes identically however its lines are ordered. A `FIXED_PRICE_SET` saving is shared across the set's units in proportion to their prices. *(This allocation method is not stated in BLUEPRINT §9; confirm in M2-T18.)*

**Manual discounts** ("sorry it was late, 10% off") are not coupons: they are `PERCENT`/`FIXED` adjustments entered by staff, with a manager PIN above the threshold (Q-07, default: more than 10% or more than 500).

**In the CSV.** `coupons.csv`.

**Open:** Q-05, Q-07.

---

## 8. Time-based pricing & store hours

**Store hours.** Orders outside `hours.csv` fail validation with `STORE_CLOSED` (§9.2 step 1), except future orders placed for a time the store is open. A closed day has blank `open`/`close`.

**Business day.** Reports, order numbers and cash counts group by `business_date`, which rolls over at the cutoff time (Q-14, default 04:00 local). An order at 00:30 belongs to the previous calendar day's business date.

**Order numbers.** `display_number` resets at the start of each business day, starting at 1 (Q-15 default).

**Time rules on prices** (§9.9). A price book may carry time rules that override base prices in a window (for example, Mon–Thu 11:00–14:00 lunch prices). The rule is evaluated against `PricingContext.at` (the order's promised/placed time, in the store's time zone, Q-01). Channel overrides exist but default to "same as counter".

**In the CSV.** `hours.csv`. Time-rule price books have **no CSV in M0**; express lunch pricing with a combo or a `FIXED_PRICE_SET` coupon for now (§6).

**Open:** Q-01 (time zone), Q-14, Q-15.

---

## 9. Fees

| Fee | Default | Taxed? | Open question |
|---|---|---|---|
| Delivery fee | Per zone from `delivery_zones.csv`; placeholder zone: 300, minimum order 1500. Address outside all zones → `OUT_OF_ZONE`; subtotal under the zone minimum → `BELOW_DELIVERY_MINIMUM`. | **No** (default) | Q-06 |
| Service fee | None | n/a | Q-17 |
| Card surcharge / cash discount | None. If introduced, California fee-display rules (SB 478 / SB 1524) govern how it must be shown. | n/a | Q-17 |

Fees are their own lines, never menu items, and are added at §9.2 step 7 after discounts. `FREE_DELIVERY` coupons zero the delivery fee line.

---

## 10. Tax categories & rounding

**Categories.** `PREPARED_FOOD`, `BEVERAGE`, `MERCHANDISE`, `NON_TAXABLE`. Each item names one in `items.csv`. Each category has a rate per location from config (§9.8).

**Rates.** Cassidy's: **9.75%** on food and drink (Watsonville combined rate; Q-01 answered 2026-11-07, exemptions and rounding still to confirm with the accountant). The placeholder menu keeps 0% for its fixtures. The worked examples below use an **example rate of 9.00% for every category** purely to show the arithmetic.

**Rounding.** For each tax category: taxable base = sum of that category's post-discount line totals (plus taxable fees, if any). Tax = base × rate, rounded **half-up once per category per order**. Order tax = sum of category taxes. The rates used are stored on the order revision.

**Tips** are never part of pricing and never taxed (§9.2 step 9). Delivery fee taxability is a per-location flag (Q-06: taxed at Cassidy's, owner 2026-11-23; the placeholder menu's default is not taxed).

---

## 11. Order of operations

Copied verbatim from `docs/BLUEPRINT.md` §9.2. This order is fixed; changing it requires an ADR.

> ### 9.2 Order of operations (fixed; changes require ADR)
> 1. Validate structure and availability (menu version, 86'd items, store hours, channel availability).
> 2. Line base price = variant (size) price from the active price book (location + time rules).
> 3. Modifier prices per portion/action rules (§9.3), included-topping credits (§9.4).
> 4. Line extended = (base + modifiers) × quantity.
> 5. Combos/bundles applied (§9.6) — they replace component prices.
> 6. Line-level discounts, then order-level discounts/coupons (§9.7), per stacking rules.
> 7. Fees (delivery fee, service fee *(confirm Q-17)*).
> 8. Tax per tax category on the post-discount taxable base (§9.8).
> 9. Tips are **not** part of pricing; they're added at payment and never taxed.

---

## 12. Worked examples — PLACEHOLDER

All five examples use the **fake template menu** in `docs/discovery/menu-template/` and these **placeholder** settings:

| Setting | Placeholder value | Decided by |
|---|---|---|
| Half-portion factor | 0.5, round half-up | Q-02 |
| Half-and-half policy | `HIGHER_HALF` (the real default is now `MAX_SECTION`, ADR-0011; these placeholder examples keep the older policy) | Q-03 |
| Removal credit / swap rule | none / free same-or-lower tier | Q-04 |
| Stacking | one order coupon + line deals, no double discount | Q-05 |
| Delivery fee | zone_1 = 300, not taxed | Q-06 |
| Tax rate (example only) | 9.00% on every category | Q-01 |
| Lunch time rule (example only) | Mon–Fri 11:00–14:00: Build Your Own small base 899 | Q-05 |

Amounts are integer cents. Each example walks the nine steps of §11.

### Example 1 — PLACEHOLDER — Large build-your-own, pepperoni whole, mushroom left half (counter pickup)

| Step | What happens | Cents |
|---|---|---|
| 1 Validate | Store open, nothing 86'd, counter channel OK | — |
| 2 Base | `pizza_cheese` large | 1599 |
| 3 Modifiers | pepperoni `WHOLE` large = 200; mushroom `LEFT` large = 200 × 0.5 = 100 | +300 |
| 4 Extended | (1599 + 300) × 1 | 1899 |
| 5 Combos | none | — |
| 6 Discounts | none | — |
| 7 Fees | pickup: none | 0 |
| 8 Tax | PREPARED_FOOD 1899 × 9.00% = 170.91 → 171 | 171 |
| 9 Tips | not part of pricing | — |
| **Total** | 1899 + 0 + 171 | **2070** |

Explanation lines: `Large base $15.99` · `Pepperoni $2.00` · `Mushroom (left half) $1.00` · `Tax 9.00% $1.71`.

### Example 2 — PLACEHOLDER — Large half Combination / half custom pepperoni, extra cheese whole (counter pickup; mirrors BLUEPRINT §21.4)

| Step | What happens | Cents |
|---|---|---|
| 1 Validate | OK | — |
| 2 Base | `HIGHER_HALF` (placeholder policy; `MAX_SECTION` would give 2149 with no charge for the cheaper half's pepperoni): left = Combination large 2149; right = custom: build-your-own base 1599 + pepperoni half 100 = 1699. Higher = **2149** | 2149 |
| 3 Modifiers | pepperoni `RIGHT` on the cheaper half: 200 × 0.5 = 100. Cheese `EXTRA` `WHOLE`: +1 portion = 200 | +300 |
| 4 Extended | (2149 + 300) × 1 | 2449 |
| 5 Combos | none | — |
| 6 Discounts | none | — |
| 7 Fees | none | 0 |
| 8 Tax | PREPARED_FOOD 2449 × 9.00% = 220.41 → 220 | 220 |
| 9 Tips | — | — |
| **Total** | 2449 + 220 | **2669** |

Subtotal 2449 matches the §21.4 fixture (which runs at 0% tax → total 2449). See §5 note on what "extras" means.

### Example 3 — PLACEHOLDER — Two Large Deal + 2-liter, coupon SAVE5, delivery to zone_1 (phone)

| Step | What happens | Cents |
|---|---|---|
| 1 Validate | Address in zone_1; delivery channel PHONE OK | — |
| 2 Base | Pizza A `pizza_cheese` large 1599; Pizza B large 1599; `soda_2l` 349 | 1599 / 1599 / 349 |
| 3 Modifiers | A: sausage `WHOLE` 200. B: pepperoni `WHOLE` 200 | +200 / +200 |
| 4 Extended | A 1799 · B 1799 · soda 349 | 3947 |
| 5 Combos | Staff accept the suggested **Two Large Deal** (2799, 1 topping each included). It replaces A + B (3598 → 2799). Lines: combo 2799 (PREPARED_FOOD), soda 349 (BEVERAGE). Subtotal | 3148 |
| 6 Discounts | `SAVE5` (FIXED 500, min 2500 ✓, one order coupon). Allocated by share: combo 2799/3148 × 500 = 444.57 → 445; soda 349/3148 × 500 = 55.43 → 55. Sum 500 ✓ | −500 |
| 7 Fees | Delivery zone_1 = 300; minimum 1500 ✓; not taxed | +300 |
| 8 Tax | PREPARED_FOOD (2799 − 445 = 2354) × 9% = 211.86 → 212. BEVERAGE (349 − 55 = 294) × 9% = 26.46 → 26 | 238 |
| 9 Tips | driver tip added at the door, not here | — |
| **Total** | 3148 − 500 + 300 + 238 | **3186** |

Shows: combo replacing component prices, a minimum-subtotal coupon, discount allocation across two tax categories, an untaxed delivery fee.

### Example 4 — PLACEHOLDER — 2 × Medium Garden Veggie, NO onion, SUB sausage for black olive, ADD pepperoni (dine-in)

| Step | What happens | Cents |
|---|---|---|
| 1 Validate | OK; dine-in table 4 | — |
| 2 Base | `pizza_garden_veggie` medium (recipe: mushroom, onion, black olive, bell pepper, tomato) | 1749 |
| 3 Modifiers | `REMOVE` onion = 0 (no credit, Q-04). `SUBSTITUTE` black_olive → sausage: both tier A → free swap = 0. `ADD` pepperoni `WHOLE` medium = 175 | +175 |
| 4 Extended | (1749 + 175) × **2** | 3848 |
| 5 Combos | none | — |
| 6 Discounts | none | — |
| 7 Fees | none | 0 |
| 8 Tax | PREPARED_FOOD 3848 × 9% = 346.32 → 346 | 346 |
| 9 Tips | — | — |
| **Total** | 3848 + 346 | **4194** |

Kitchen ticket prints: `2× MED GARDEN VEGGIE · NO ONION · SUB SAUSAGE FOR BLACK OLIVE · PEPPERONI`. Had the swap been to grilled chicken (tier B), the placeholder rule charges 175 for the chicken and gives no credit (see §4; owner to confirm).

### Example 5 — PLACEHOLDER — Wednesday 12:15, small 1-topping at lunch price + 12-pc wings, coupon SAVE5, pickup; $3 tip at payment

| Step | What happens | Cents |
|---|---|---|
| 1 Validate | Wed 12:15 inside hours; channel PHONE → pickup | — |
| 2 Base | Lunch time rule active (Mon–Fri 11:00–14:00): `pizza_cheese` small = **899** instead of 1099. `wings_bone_in` 12pc = 1599 | 899 / 1599 |
| 3 Modifiers | pepperoni `WHOLE` small 150. Wing sauce buffalo 0 | +150 / +0 |
| 4 Extended | pizza 1049 · wings 1599. Subtotal | 2648 |
| 5 Combos | none offered (lunch combo needs the salad) | — |
| 6 Discounts | `SAVE5` min 2500 ✓. Allocation: pizza 1049/2648 × 500 = 198.07 → 198; wings 1599/2648 × 500 = 301.93 → 302. Sum 500 ✓ | −500 |
| 7 Fees | pickup: none | 0 |
| 8 Tax | PREPARED_FOOD (1049 − 198) + (1599 − 302) = 2148 × 9% = 193.32 → 193 | 193 |
| 9 Tips | 300 tip entered on the reader at payment. **Not** in the order total; never taxed | (300) |
| **Total** | 2648 − 500 + 0 + 193 | **2341** |

Amount charged to the card = 2341 + 300 = 2641; the order's `totalCents` stays 2341.

---

## 13. Policy decisions table

Fill in `Chosen` from the owner's answers (M2-T18). Until then the engine uses the default marked **(default)**.

| Policy | Options | Chosen | Source |
|---|---|---|---|
| Half-pizza topping price | 50% of whole, rounded half-up **(default)** · full price per half | **half the add-on, on any section (FLAT_HALF)** | Q-02 ✔ |
| Portion modes sold | WHOLE/LEFT/RIGHT only · + thirds · + quarters | **halves, thirds and quarters; one style per pizza; Personal never split** | Q-02 ✔ |
| Split pizza price | `MAX_SECTION` **(default)** · `HIGHER_HALF` · `AVERAGE` · `SUM_OF_HALVES` | **MAX_SECTION** | Q-03 ✔ |
| DOUBLE counts as | 2 toppings **(default)** · 1 topping | | Q-04 |
| EXTRA counts as | 1 topping **(default)** · 2 toppings | | Q-04 |
| Credit for removing a specialty topping | none **(default)** · credit at topping price · credit at half price | | Q-04 |
| Substitution, same/lower tier | free 1-for-1 **(default)** · charge new topping | | Q-04 |
| Substitution, higher tier | charge full new topping, no credit **(placeholder)** · charge the difference · not allowed | | Q-04 |
| Topping tiers in use | A/B/C as set in `modifiers.csv` · single tier | | Q-04 |
| Coupon stacking | one order coupon + line deals, no double discount **(default)** · no stacking at all · unlimited | | Q-05 |
| Coupons on combos | not allowed · allowed (combo counts as a line) **(default)** | | Q-05 |
| Delivery fee structure | flat 300 **(default placeholder)** · per zone (`delivery_zones.csv`) · by distance | | Q-06 |
| Delivery minimum | 1500 **(default placeholder)** · per zone | **2500** (owner, 2026-11-23) | Q-06 |
| Delivery fee taxed | no **(default)** · yes | **yes** (owner, 2026-11-23) | Q-06 |
| Manual discount needing manager PIN | > 10% or > 500 **(default)** · other threshold | | Q-07 |
| Business-day cutoff | 04:00 local **(default)** · other | | Q-14 |
| Order numbers | reset daily, start at 1 **(default)** · continuous · other start | | Q-15 |
| Service fee / surcharge / cash discount | none **(default)** · service fee % · card surcharge · cash discount | | Q-17 |

---

## 14. What M2-T18 must do to finalize this document

**Status after M2 (2026-11-07).** The engine is complete against this document; 348 golden fixtures and 31 property tests pin it. Item 4 is partly resolved by lead decisions recorded above: discount allocation and tie-breaks (§7), the FIXED_PRICE_SET split (§7), what a combo slot covers (§6), and the single rounding under `SUM_OF_HALVES` (§5). None of them changes §9.2, so no ADR. Items 1–3 and 5, and the §4 / §5 readings, need the owner's answers to Q-01…Q-07 and the SP1 menu export; until then every number here is a placeholder.


1. Replace every `Q-xx` default with the owner's answer and fill the `Chosen` column.
2. Replace the fake menu numbers with Cassidy's real menu (imported from the filled CSVs by M0-T04).
3. Re-run the worked examples with real prices and the real tax rate; promote matching golden fixtures from `placeholder` to `verified` (§9.10) after the owner checks them against SP1 receipts.
4. Resolve the ambiguities flagged in §4 (higher-tier substitution), §5 (meaning of "extras" under `HIGHER_HALF`) and §7 (discount allocation method); write an ADR if the resolution changes §9.2.
5. Remove the PLACEHOLDER banner.
