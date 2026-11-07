# ADR-0011: Split pizzas are priced as their most expensive section

- **Status:** Accepted
- **Date:** 2026-11-07
- **Related tasks:** M2-T04, M2-T07, M2-T17, M2-T18, M3-T08

## Context
The owner's menu and pricing rules (`docs/discovery/CASSIDYS_MENU_AND_PRICING.md`, §3.6) describe how Cassidy's prices split pizzas today, and they differ from the placeholder reading in BLUEPRINT §9.5 (`HIGHER_HALF`: the pricier half's base plus half-portion charges for everything on the other half):

1. Any pizza, specialty or size can be split into **halves, thirds or quarters**; one split style per pizza; Personal pizzas are never split.
2. Each section is priced **as if it were a whole pizza of that size**: its specialty price, or the cheese price for a plain or build-your-own section, **plus its own toppings at half the regular add-on price**. The same half price applies to a topping on a half, a third or a quarter.
3. **The pizza costs the most expensive section.** Toppings on the other sections do not add to the price.
4. Toppings on the **whole** pizza add the full add-on price.

Worked examples from the owner: half Combination / half pepperoni (Large) = 34.29; half pepperoni + mushroom / half cheese = 24.99; half Combination with extra mushroom on that half / half cheese = 35.84; a quarter Hawaiian, rest cheese = 28.09; cheese on the whole plus pepperoni on one quarter = 26.54.

## Decision
- The cart line's `halves` becomes `sections` (`style: HALVES | THIRDS | QUARTERS`, two to four parts, each a pizza of the line's size with its own modifiers). Whole-pizza modifiers stay on the line.
- A new split-pricing policy `MAX_SECTION` is the default: section price = section base (specialty or build-your-own) + that section's toppings at the partial-topping price; line base = the maximum section price; whole toppings at full price. The earlier options (`HIGHER_HALF`, `AVERAGE`, `SUM_OF_HALVES`) stay selectable for other operators and for the existing fixtures.
- A new partial-topping policy `FLAT_HALF` is the default: a topping on any section costs `whole × halfPortionFactor` regardless of the section's size. `BY_FRACTION` (quarter = ¼) stays available.
- Sizes can refuse splitting (`variant.allowsSections: false`); the menu's allowed styles are a policy (`sectionStyles`).
- The kitchen ticket still lists every section's toppings; only the price changes.

## Alternatives considered
- **Keep `HIGHER_HALF` and add thirds/quarters to it.** Rejected: it charges toppings on the cheaper section, which the owner's examples contradict (half Combination / half pepperoni is 34.29, not 35.84).
- **Model thirds/quarters as several lines.** Rejected: one pizza is one line on the ticket, one base price, one kitchen item.

## Consequences
- Good: the engine prices exactly what the counter charges today; the owner's eleven worked examples become verified golden fixtures.
- Bad: contract change (`halves` → `sections`) touches the pricing engine, 50 fixtures, the property tests and the spec; the placeholder half-and-half fixtures pin `HIGHER_HALF` explicitly so they keep testing that option.
- Follow-ups: M3-T08 pizza builder offers one split style per pizza and hides splitting for Personal; M4 ticket layout prints sections (T1/T2/T3, Q1…Q4) the way the kitchen reads them.
