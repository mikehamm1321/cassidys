# POS layout and order taking (owner direction, 2026-11-09)

The owner keeps SelbySoft SP-1 for one reason: staff take orders fast and without
thinking. This note records what SP-1 does in **layout and flow only** (its look, colours
and software are outdated and are not copied), compares our POS, and lists the changes.
Source: six photos of the shop's SP-1 terminal (Elo 15", about 1024 × 768).

## What SP-1 does well

1. **The ticket is always on the left.** It never hides behind a sheet. The item being
   built shows as a highlighted line at once ("add PIZZA") and fills in as you tap;
   the running total sits under it.
2. **Every button is picture-coded,** with a short label under the picture: menu groups,
   items, sizes and ingredients. Staff find things by picture before reading.
3. **Start screen = menu groups.** Big picture tiles (Pizza, Sands, Salads, Apps,
   Beverages, Beer, Wine, Sides, Gift, Retail, Spec Pizzas), with the front-desk tools
   below them (Phone/ID search, On hold, Customer file, Review ticket, Paid out, Misc
   charge, Delivery driver, Gift card).
4. **Inside a group, one screen, top to bottom, in the order you think:**
   - group tabs across the top (jump to Sands or Beverages without going back);
   - row 1: the item or size (EX LRG, EX LRG PAN, LARGE, LARGE PAN, MEDIUM, ...);
   - row 2: **Specialties** for that choice (Pastrami, Salami, Combo, Ham, Turkey);
   - row 3: **Ingredients** as a picture grid (chips, dressings, cheeses, meats,
     vegetables). Everything fits without scrolling.
5. **A clear sequence with a fixed action bar.** Tap a size, then a specialty, then
   ingredients. **Next** finishes this item and starts another, **Repeat** copies it,
   **Multiple** sets the quantity, **Delete Unit** removes it. Coupon, Disc and Comment
   are always in the same place. **Complete Ticket** (the one red button) ends the order.

## Where our POS differs today (checked in the browser at 1024 × 768)

- The ticket is on the **right**, and only about one line shows when the caller card,
  customer button and totals are on it.
- Categories are a text list on the left (F1–F6); items are small text cards with a
  lot of empty space; no pictures.
- Tapping a pizza opens a **full-screen builder that hides the ticket.** Sizes are on top,
  but crust, sauce, cheese, split, the specialty pizzas and finally the toppings stack
  below. The toppings (the most-used buttons) are at the very bottom, in their own
  scrolling box under a page that also scrolls.
- Sandwich and other options open in a **side sheet over the ticket**, which scrolls.
- The order type (Pickup or Delivery) is chosen first, on its own screen.

What already matches and stays: keyboard shortcuts, touch-sized buttons, the hub
pricing everything, the open orders board, half and quarter toppings, manager PIN
approvals, the AI caller card.

## The changes

1. **Ticket on the left, always visible,** on every order screen including while building
   a pizza. The line being built is highlighted and updates as you tap; the total and
   the Send button stay under it.
2. **Group tabs across the top** of the work area (Pizza, Specialty, Apps, Salads,
   Sandwiches, Beverages), always one tap away; F1–F6 keep working.
3. **Pizza on one screen, in SP-1 order:** sizes (with crust as pan / regular choices on
   the same row, like EX LRG PAN), then the specialty pizzas, then the toppings grid,
   all visible at 1024 × 768 without scrolling. Sauce, cheese and split (halves,
   thirds, quarters) become compact controls beside the toppings instead of rows above
   them. Tap a topping = whole; the existing portion control stays for halves.
4. **Sandwiches, salads and the rest the same way:** item row, then specialties, then
   options inline in the work area, never a sheet over the ticket.
5. **A fixed action bar:** Next item, Repeat, Quantity, Remove item, then Coupon,
   Discount, Note, and one primary **Finish & pay** (our Complete Ticket; it was Send to
   kitchen and Send & pay until the owner's request of 2026-11-13).
6. **Pictures on buttons:** each menu group, item and topping can carry a picture, set in
   the admin menu editor; until a picture is set, the button shows a clear icon. Labels
   stay under the picture, in short plain words.
7. **Start screen:** menu-group picture tiles with the front-desk tools under them (phone
   search, open orders, customer, AI orders, cards), like SP-1. Pickup or Delivery
   moves to the ticket (one tap, defaulting to Pickup) instead of a screen of its own.

Every change keeps the rule that the hub prices the order; this is layout only.

## Owner choices (2026-11-09)

- **Pictures:** a built-in icon set now, so every button has a picture; the owner's own
  photos later, uploaded per entry in the admin menu editor, replace the icons.
- **Pickup / Delivery:** moves onto the ticket. Every order starts on the menu; the
  ticket shows Pickup with a one-tap switch to Delivery (which asks for the customer and
  address).
- **Pizza sizes:** one row with the pan versions (EX LARGE, EX LARGE PAN, LARGE, LARGE
  PAN, ...): one tap picks size and crust.

## Visual design (owner direction, 2026-11-09: colour and logo from the printed menu)

White surfaces for readability; the menu's colours and logo carry the brand, used
sparingly so they never compete with the order.

| Role | Value | Where |
|---|---|---|
| Brand band | deep maroon `#561219` | the header across every screen |
| Gold | `#d8be72` (menu rules), logo gold `#fdcd8c` | the logo, the double rule under the header, the bar under the selected menu group |
| Maroon | `#7b1d27` | where staff act: the selected group or option, primary buttons (Send, Done) |
| Ink / muted | `#24191a` / `#6b5d5c` | text; both well above 4.5:1 on white |
| Surfaces / lines | `#ffffff`, `#f4f0ee`, `#ddd3cf` | page, keypad side keys, tile borders |
| Danger | `#c62828` | a brighter red than the brand maroon, so Discard never reads as brand |

- **Type:** one family, Bahnschrift (built into Windows, so offline): a DIN signage face
  whose semi-condensed width fits menu names on tiles; prices use tabular figures.
- **The one bold element:** the maroon band with the gold chef logo (converted from the
  owner's CorelDRAW PDF to SVG by `scripts/dev/logo-pdf2svg.mjs`) and the menu's double
  gold rule under it. Everything else stays flat and white: bordered tiles, no shadows
  except on sheets, sentence case (no all-caps labels).

## Slices (each shipped and checked on its own)

- **UX-1 Layout shell:** ticket on the left; group tabs across the top; start on the
  menu with Pickup on the ticket; front-desk tools on the start screen.
- **UX-2 Inline items:** item row, specialties and options in the work area (no sheet
  over the ticket); the line being built is highlighted on the ticket and updates as you
  tap; the fixed action bar (Next item, Repeat, Quantity, Remove item, Coupon, Discount,
  Note, Finish & pay).
- **UX-3 Pizza on one screen:** sizes with pan versions, specialties, toppings grid, with
  sauce, cheese and split as compact controls; no scrolling at 1024 × 768.
- **Done 2026-11-09 (UX-2 for pizza, UX-3, ticket):** one Pizza tab (all pizza categories); the tab is the builder beside the ticket, opened at once: sizes largest first with the pan versions under them, then (after a size, with one short reveal) split, specialties, toppings, sauce and cheese, and a bottom bar (Cancel, quantity, Note, Done). The pizza shows on the ticket as it is built (tinted, dashed: not printed yet); Done adds it and a fresh pizza waits at the sizes (as SP-1 Next). A tab switch never drops a started pizza. Drafts only: a sent order opened for a fix starts no pizza. The ticket reads as a printed slip: quantity column, each change on its own line, dashed rules, a tear line above the totals. The empty caller bar takes no room on the order screen.
- **Done (UX-2b):** sandwiches, salads and the rest the same way: the item row stays on top with the chosen item highlighted, its options open inline below (not a sheet over the ticket), Cancel and Add on a bar at the bottom; another item switches the options, another group or Esc closes them.
- **Done (UX-4, icons):** an authored icon set (one stroke weight, no emoji) on the start screen's menu-group tiles, large and in maroon; the pizza size row draws each size to scale, pan with a thick crust ring. Group tabs on the order screen stay text, as SP-1's. Items and toppings wait for the owner's photos (a repeated category icon would not tell items apart).
- **UX-4 Pictures (photos, later):** icons on groups, items and toppings; an optional picture per menu
  entry set in the admin (photo upload after that).
- **Done 2026-11-09 (SP-1 pass 2, owner photos of the order flow; LAYOUT and UI only):**
  - **Bands that page, never scroll.** Sizes (one row, largest first, each size then its pan
    version), Specialties (one row; split sections lead it on a split pizza) and Ingredients
    (7 × 3: sauce and cheese choices first, then toppings). When a band has more than fits,
    its last cell is a More arrow and the next page starts with Back; every button keeps its
    place (`PagedGrid` in packages/ui). All three bands show from the start, empty until a
    size is chosen. The size row shows name and price only (no room for the size pictures).
  - **The action corner, bottom right.** Two rows under the work area, beside the ticket:
    the pizza's own buttons (Cancel, Minus, Extra, Split, Note, −, +, Next) above, the
    order's buttons (Discard, Finish & pay; once sent: Cancel order, Pay, Done) below
    (wave 17: one Finish & pay replaced Send & pay and Send to kitchen). Away from the pizza, the next item's quantity (− n +) sits at
    the corner's left. None of the order's actions stay under the ticket.
  - **Modes instead of crowding.** Minus shows only what is on the pizza, one tap each to take
    it off. Extra makes a topping tap open light / extra / on the side / a half. Split turns
    the Specialties band into the split choices; sections then lead the band.
  - **Next, as SP-1.** Done is now Next. Tapping another menu tab adds a finished pizza first,
    as Next would (the builder's own Next runs); a pizza still missing something stays, with a
    prompt.
  - Checked at 1024 × 768 with a print warning showing (the tightest case): everything fits.
  - Not in this pass (owner feedback first): Coupon, Discount and Repeat in the corner (the POS
    has no coupon or discount screen yet).
- **Done 2026-11-09 (SP-1 pass 3, owner photos of SANDS and Pesto Chicken):**
  - **Every other group like the pizza.** The items in a fixed row that pages (4 × 2); the
    chosen item's choices in one 7 × 3 grid under it, as SP-1's Pizza Sand (chips, side salad,
    extra, no cheese, the toppings, then More); the item's Cancel, −, +, Next in the corner
    above the order's buttons. Nothing scrolls.
  - **Forced choices first and alone** (SP-1's forced modifier group): while a group the
    cashier must answer is unanswered, its grid shows only that group's choices under a red
    "Forced choice: Side, pick one" (Pesto Chicken: "Bacon, pick one"); once answered the full
    grid returns with the answer selected. Next stays off until every forced group is answered.
  - A whole pizza's specialties keep their page when one is picked; on a split pizza a pick
    returns to the first page, where the section tiles show it.
  - The ticket's draft row drops a price the hub no longer stands behind (an unanswered forced
    choice) instead of naming the previous pizza.
  - ~~Known gap: Pesto Chicken as one half is not asked about bacon~~: closed the same day, below.
- **Done 2026-11-09 (forced choices on a half; owner: "The pesto needs to ask even if it's a half
  pizza. Once it is answered, it should stay on there along with all the other ingredients from
  the specialty the same way SelbySoft currently does it.")**
  - A specialty's own forced choice (a group the plain pizza does not have: Pesto Chicken's Bacon /
    No bacon) is asked on its half, alone, as on a whole pizza; each half that is Pesto Chicken
    asks on its own. The hub enforces it there, prices a paid answer at the half price like a
    half topping, and prints it for that half ("BACON (left)"). Which groups count: pricing
    `specialtyOnly`, groups on some specialty and on no plain pizza (never one every specialty
    carries, and none when the menu has no plain pizza); on a split pizza such a group is never
    a whole-pizza choice. The POS builder mirrors the rule.
  - Known, not changed: on a half, the sauce tiles still set the whole pizza's sauce (the half's
    recipe sauce shows as Included beside them).
  - Answered, it stays in the grid, marked "Required" so it reads apart from the extra-topping
    Bacon, and the half shows its whole recipe as Included (pesto sauce, chicken, tomatoes, red
    onion, garlic). Splitting a whole Pesto Chicken copies its answer to every half; going back
    to whole keeps the first half's answer; making the half another pizza drops it.
  - The AI caller is told the same rule and asks for the half's bacon (clarify).
- **Done 2026-11-11 (the look, owner photos of SP-1: layout, contrast, buttons and pictures only):**
  the owner found the white, text-only tiles boxy and bland beside SP-1. What SP-1 gets right is
  kept and drawn fresh, in the shop's palette (`apps/pos/src/look.css`, every rule under `.pos-app`):
  - **A picture on every button** (`apps/pos/src/icons/FoodPictures.tsx`, about 70 authored colour
    drawings chosen by the menu name: sizes drawn to scale with the pan shown, each specialty, each
    topping, sauce and cheese choices with light / extra / no, sandwiches, sides, drinks, the menu
    groups). No photos, no download, works offline; the owner's own photos can still replace them.
    The old one-colour line icons (`MenuIcons.tsx`) and their test are removed.
  - **Bands on their own colours:** sizes on cream, specialties on rose, ingredients on sage, white
    raised tiles on top, the page a warm stone so tiles and the ticket stand off it. A forced choice
    turns its band pink with a red rule. More and Back are dark buttons, plainly not food.
  - **Buttons coloured by what they do:** blue for this item (Cancel, Minus, Extra, Split, Note,
    quantity, Next the strongest), green for taking money (Pay), maroon for Finish & pay
    and for what is chosen, red outline for Discard, gold for a mode that is on. A button
    that is off is flat grey, not a pale copy. Buttons have an edge and go down when pressed.
  - **The ticket:** a maroon head with the gold rule, and SP-1's yellow for the line being built.
  - **Menu group tabs** carry their picture; the start screen's group tiles are larger pictures and
    the order types are blue.
  - A band tile holds the picture top left, the price top right and the name under them; a badge
    (Extra, Left, 86) takes the price's corner. To give each ingredient row the height for this at
    1024 x 768 the order screen uses the page to its edges and the order's buttons are 60 px high
    (the touch floor is 56). Checked in the browser at 1024 x 768: pizza with toppings, a sandwich
    with a forced choice, the start screen; nothing scrolls, no console errors.
  - This replaces two lines of the 2026-11-09 visual design above: tiles are no longer flat with no
    shadows, and pictures no longer wait for the owner's photos.
- **Done 2026-11-13 (wave 17, one Finish & pay; owner: "There shouldn't be a split 'Send & pay'
  or 'Send to kitchen'"):**
  - One primary **Finish & pay** (Ctrl+S) on a new order. It asks what the order still needs
    (type, table or time, customer or delivery details), then opens the **Finish & pay** sheet.
    Nothing is sent before its Done.
  - The sheet: how it is paid on the left, the order on the right (type, customer, every line
    with quantity, changes and note, discounts, fees, items, tax, total, all from the hub's
    quote). **Cash** (F1: the cash handed over on a pad, the total by default, quick bills),
    **Credit** (F2: what was charged on the shop's own terminal, the total by default; less
    is a part payment) and **On hold** (F3: sent unpaid, paid later with Pay from the order or
    Orders, F9). On hold shows for every order type. A delivery has no Cash (the driver
    collects it). Without the payment permission, or while the hub does not have the order
    in full, only On hold. With the hub's own card reader switched on (ADR-0014 keeps it off),
    **Pay by card** (F4) opens the card sheet after the send.
  - **Done** (Enter) sends the order (submit, then FIRE, so the kitchen tickets print now;
    a scheduled order is not fired), then asks the hub what is due and records the payment
    once, through the same call as Pay (so the hub opens the drawer and, with its
    `RECEIPT_AUTO_PRINT` setting on, prints the receipt exactly as for Pay). Cash with change shows
    the hub's change until Next order (Enter); otherwise the screen goes on to the next order.
  - **X, Escape and the backdrop** go back to the order exactly as it was, at every step
    before Done. While Done is working the sheet cannot be closed. If the payment is not
    recorded after the send, the sheet says so and offers **Record payment** (the same record
    again with the same key, or the pay sheet after a refusal); closing it leaves the sent
    order on screen with Pay. With the hub away the send queues and no payment is recorded:
    the cashier records it from Orders once the order has reached the hub.
- **Done 2026-11-14 (wave 19, owner: "I didn't see a clear way to cancel an item ... clicked
  discard and it ended the whole ticket instead of that one item"):**
  - **A bin on every ticket line,** at the right end of the row (48 x 56 px, named
    "Remove <item>"). It takes that one line off, exactly as Remove in the builder, the item
    tiles or the line sheet: on a new order the line goes at once (there is no undo; ring it up
    again); on a sent order the hub's rules and the manager PIN apply. The row itself still
    opens the line. The pizza being built has the bin too: a new pizza is cancelled (the
    order stays); a line open in the builder for a change is taken off.
  - **Words that say what they throw away:** the order's red button is **Discard order** (Esc);
    its sheet asks "Discard the whole order?" and opens on **Keep order**. The pizza
    builder's Cancel is **Cancel item** (Esc), as is an item's (wave 19).
  - **Pictures fit their tile:** each tile of a paged grid sizes its photo from the tile itself
    (CSS container units), at any screen size. Ingredients and extras: the height the two-line
    name leaves, 32 px at least, up to 110 px. The items row: as tall as the tile (50 px),
    at most a third of its width. A step's answers: tiles stop at 280 px tall at the top of
    their band, the photo 56 to 160 px, a soda wordmark as wide as its tile allows (up to 240 px).
- **Done 2026-11-14 (wave 20, discounts; owner: "There should be a button for coupons/%
  discounts", "coupons do not get stacked", ">10% needs manager"):**
  - **Discounts** sits with the order's buttons in the corner (between Discard order and
    Finish & pay; on a sent order after Cancel order). It opens the **Discounts** sheet: one
    large tile (72 px) per discount on the published menu that staff may give, percent ones
    first, smallest first (10%, 15% business, 15% school, 20% employee), then the $ off ones,
    biggest first ($3 off an XL, $2 off a Large, $1 off a Medium). The tile names the
    discount as the menu does.
  - A tile that does not fit the ticket is greyed out with the reason under its name ("No
    Extra Large pizza on the ticket", "Add an item first", "Not for website orders"). The
    one on the order is marked and reads "On this order"; the 15% and 20% tiles read
    "Manager PIN". The sheet says "One discount per order. Choosing another replaces ..."
    and has **Remove discount** (off when there is none) and **Back**.
  - Choosing a tile closes the sheet and sends one change: whatever discount is on comes off,
    the chosen one goes on. Over 10% the hub asks for a manager and the PIN sheet opens; the
    same change is sent again approved. The ticket shows the discount line and amount exactly
    as the hub priced it. The screen never works out an amount; what fits is only a hint, the
    hub decides (a refusal shows as "Could not change the order").
  - One discount per order means one coupon or staff discount: an automatic deal may sit beside
    one staff discount (Cassidy's menu has no automatic deals today).
  - The 15% and 20% tiles are off ("Needs the hub for a manager PIN") while the order has
    changes waiting for the hub or the hub is away: a manager can only approve at the hub,
    and a queued discount the hub refuses would hold the order (and its send) for a person.
  - Taking off or changing the pizza a coupon needs (the only XL with $3 off an XL on): the
    hub refuses, and the screen asks once: **Remove the $3.00 off an Extra Large pizza
    discount and make the change**, or **Keep the order as it is**. The first sends the
    coupon's removal and the change together, in one change.
- **Done 2026-11-14 (wave 21, lunch specials; owner: "then there should be a button for lunch
  specials", and the trifold flyer):**
  - **Lunch specials** sits beside **Discounts** in the corner. It opens the **Lunch
    specials** sheet: four large tiles (72 px), each the special's name and the menu's price
    (Personal pizza and soda $8.99, Sandwich and soda $11.49, Personal pizza, salad and soda
    $13.99, Sandwich, salad and soda $14.59). Outside Monday to Friday, 11am to 4pm (shop
    time, by the terminal's clock when the sheet opens) the tiles are greyed out with
    "Monday to Friday, 11am to 4pm"; a special with a sold-out slot says "Sold out: Soda".
    Only for counter and phone orders.
  - Choosing one asks its slots one at a time, headed "1 of 2: Sandwich": pick, Next, pick,
    Next. The sandwich: its six tiles (the pastrami reads +$1.00, the menu's surcharge), then
    the sandwich's own questions (cheese, chips or salad, dressing, extras, comes with) in the
    item options panel. The soda: the 16 oz bottle or a fountain soda, then the flavour. The
    salad: its dressing. The pizza: the pizza builder beside the ticket, offering only the
    Personal size; a specialty chosen there is refused on the spot ("Not the special's
    pizza") and the builder opens again. **Cancel special** (or the builder's Cancel item, or
    Esc) drops the whole unfinished special: nothing reaches the ticket until the last slot
    is answered, then every line goes on in one change.
  - On the ticket a special is one group: its name with one bin, its lines (no bin each, one
    of each), then **Special saving** with the hub's amount; the totals do not list it again.
    The bin takes the whole special off in one change (a sent order: the hub asks for a
    manager as for any line). A tap on a line of a special reopens that slot seeded with the
    line (the pizza in the builder, where Remove takes the whole special off; the soda's
    flavour); the change keeps the line in the special.
  - When a special is judged (the hub and the tiles, one rule): an order for later at its
    scheduled time (Monday noon for Saturday dinner: none; Monday 6pm for Tuesday noon: yes);
    otherwise at the time the order was started, but only while it is still the same
    business date (04:00 cut-off): a ticket begun at 3:58 can still take a special at 4:05,
    is sent at 4:01 and changed at 4:30 with its special priced as one; the same order
    reopened the next evening, or one started at 4:00 or later, gets none ("... is only
    offered Mon/Tue/Wed/Thu/Fri 11:00–16:00"); otherwise now.
  - The special's pizza: the builder is locked to the Personal, build-your-own, no split.
    Pan crust, extra cheese and sauces show as charged rows (+$0.95) from the hub. The item
    options panel shows no − and + while it fills a special's slot (one each).
  - The bin on a special of a sent order is one change for the hub: the manager PIN sheet
    opens once (ORDER_VOID_SENT) and the same whole special is sent again approved.
  - The hub prices the special and is the judge of its hours: a special it refuses shows as
    "Could not change the order" with the hub's words ("... is only offered
    Mon/Tue/Wed/Thu/Fri 11:00–16:00"). Specials are never suggested by themselves.
