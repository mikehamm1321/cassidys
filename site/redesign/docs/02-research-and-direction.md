# 02 · What the best pizza & restaurant sites do, and the direction for Cassidy's

## What the strongest pizzeria sites have in common

Reference set reviewed: Joe's Pizza (NYC, since 1975), Home Slice Pizza (Austin), Zachary's Chicago Pizza (Bay Area,
since 1983), Pizzeria Delfina (SF), plus general patterns from independent-restaurant sites that convert well.

1. **They lead with the real place, not stock styling.** Joe's opens on its storefront sign. Home Slice opens on its
   neon facade at night. Zachary's leads with ribbon badges ("Serving the Bay since 1983"). Their identity comes from
   their own signage, colors and history, not from a generic "Italian" theme.
2. **Heritage is a badge, not a paragraph.** Founding year, "family-owned" and awards are shown as marks and stamps,
   the way they'd appear on a box or a window.
3. **The utility answers are immediate.** Are you open right now, where are you, what's the number, where's the menu.
   This sits in a top bar or sticky action bar, and on phones it's one thumb-tap away.
4. **Menus look like menus.** They use typographic lists, grouped categories, short descriptions and real photos used
   with intent. Not 20 identical cards with 20 identical buttons. The best ones are also printable.
5. **Few, decisive calls to action.** One ordering path (here: call) that's always reachable, not repeated on every item.
6. **Everything is visible.** There are no carousels hiding most of the content, and nothing is gated behind animation.
7. **Phone-first.** Big tap targets, a sticky call/menu/directions bar, and no sticky chrome eating the screen.
8. **Fast.** Real photos, sized correctly, with width/height set so nothing jumps.

## What Cassidy's actually is

A **1975 California pizza parlor** in Watsonville:

- a cedar-shingle building with a pole sign out front
- red tables, booths, pizza boxes, beer taps and an arcade room
- a burgundy line-art chef mascot
- family-owned since 1996, with a ribbon-cutting newspaper clipping and a Good Times "Best of Santa Cruz" award
- a professional overhead food shoot

It is **not** a candle-lit trattoria, which is what the Playfair + script + gold-glow styling implied.

## Direction: "1975 California pizza parlor"

Warm, confident, a little retro, like the pizza box and the menu board, built for a hungry person on a phone.

### Type
| Role | Font | Why |
|---|---|---|
| Voice (headlines, names, statements) | **Fraunces** (variable, `SOFT` axis at 100, weights 500–900) | At heavy weight with the soft axis it has the warmth of 70s display serifs (the Cooper Black era Cassidy's was born in) without being a costume font. |
| Read-fast (nav, labels, buttons, hours, prices-style lists) | **Barlow Condensed** (500–700, uppercase, tracked) | Barlow was drawn from California highway and transit signage. It's practical, local and legible at small sizes. |
| Body | **Barlow** (400–600) | It's the same family as the labels, so the system stays tight. |

Dropped: Playfair Display, Dancing Script, Source Sans Pro.

### Color
Sampled from the brand, not invented:

| Token | Hex | Source |
|---|---|---|
| Sauce (primary) | `#7c1631` | the logo line art (~`#6e1428`), lifted slightly for screens |
| Mustard (accent) | `#e3a83a` | the gold in the full-color chef badge |
| Paper | `#f6efe3` / `#ede3d1` | menu paper / pizza-box cream |
| Ink | `#22170f` | espresso brown-black (never pure black) |
| Night | `#1c1512` | the parlor at night: beer + arcade section, footer |

All text pairs pass WCAG AA; the lowest is 6.6:1.

### Signature elements (only two, used consistently)
1. **The "Est. 1975" seal.** A mustard round stamp with ring text, like a pizza-box sticker. It appears on the Home hero
   photo and on the About pizza photo.
2. **Menu-board typography.** Condensed caps labels, dashed rules, dot markers and a printable Full Menu sheet with a
   double-rule border.

Everything else stays quiet: 6 px radius, no shadows on cards, no glows, no gradients, no scroll animations.

### Functional upgrades
- **Live "Open now · Closes 10pm" status** (Pacific time) in a slim top bar, with today's hours highlighted in the Find
  Us block
- **Sticky phone action bar**: Call · Menu · Find Us
- **Real links everywhere**: `tel:`, `#contact`, the Shopify store, and Google Maps
- **Menu category bar** that's slim and sticky with anchor links and scrollspy, replacing the 35%-of-screen header
- **"Find Us" block on every page** (`id="contact"`) with the address, phone, hours and a working map embed
- **Printable Full Menu**
- **Accessibility**: no zoom lock, skip link, visible focus rings, reduced-motion support, explicit image dimensions

### What we deliberately did *not* do
- No new copy, no rewritten headlines, no invented prices or reviews
- No new photos, AI imagery or stock textures
- No carousels, parallax, scroll-reveal, hover-scale or glow effects
- No dark mode (the brand is cream paper and burgundy, and the site never had one)
