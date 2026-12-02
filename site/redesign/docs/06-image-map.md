# 06 · Image map

Every image on the redesigned pages is an image the live site already uses, with the same file and the same alt text.
`prototype/images/` holds copies downloaded from cassidyspizza.com, with the Vite hash removed from the name.

**Finding the source in the Replit project.** Vite serves `attached_assets/NAME.ext` (imported through the `@assets`
alias) as `/assets/NAME-HASH.ext`, and `client/public/images/x.jpg` as `/images/x.jpg`. The "source" column below is
the likely path. Confirm it with the project's own `docs/PAGE_IMAGE_MAP.md` / `ASSET_MAP.json` (from the AI handoff
export), or search the codebase for the base name. **Keep using the existing imports; don't add new copies.**

## Where each image goes

| Placement | Prototype file | Likely source in the Replit project | Alt (unchanged) | Crop in CSS |
|---|---|---|---|---|
| **All pages**: header logo | `Untitled_design5_1787528438818.png` | `attached_assets/Untitled_design(5)_1787528438818.png` | Cassidy's Pizzeria Logo | 56 / 66 px, contain |
| **All pages**: footer badge | `Cassidys_logo_rgb_02.png` | `attached_assets/Cassidys_logo_rgb_02.png` | Cassidy's Pizza Logo | 128 px wide |
| Favicon | `logo.png` | `client/public/logo.png` | — | — |
| **Home**: hero | `CP2_1769180801705.jpg` | `attached_assets/CP2_1769180801705.jpg` | Cassidy's Pizza Watsonville CA — fresh pepperoni pizza with vegetables | 4:5 desktop, 5:4 phone; `fetchpriority="high"`, not lazy |
| Home: Commitment 01 | `fresh-ingredients.jpg` | `client/public/images/fresh-ingredients.jpg` | Fresh Ingredients | 4:5 tall tile |
| Home: Commitment 02 | `local-produce.jpg` | `client/public/images/local-produce.jpg` | Local Favorite | fills tile |
| Home: Commitment 03 | `IMG_8097_1752615742666.jpeg` | `attached_assets/IMG_8097_1752615742666.jpeg` | Spacious Dining | fills tile |
| Home: parlor, left | `beer-taps.jpg` | `client/public/images/beer-taps.jpg` | Premium Beer Taps at Cassidy's Pizza | 3:4 |
| Home: parlor, right | `85255006_128853958648066_3077709706739843072_n.jpg` | `attached_assets/85255006_128853958648066_3077709706739843072_n.jpg` | Pepperoni Pizza with Modelo Beer | 3:4 |
| Home: arcade | `IMG_6764.jpg` | `attached_assets/IMG_6764.jpg` | Cassidy's Pizza Arcade Room - Classic Games | 1:1 desktop / 4:3 phone, `object-position: 42% center` |
| Home: merch 1 | `IMG_0305_1754095638808.jpeg` | `attached_assets/IMG_0305_1754095638808.jpeg` | `""` | 1:1 |
| Home: merch 2 | `IMG_0308_1754095638810.jpeg` | `attached_assets/IMG_0308_1754095638810.jpeg` | `""` | 1:1, `object-position: 38% center` |
| Home: merch 3 | `IMG_0311_1754095638810.jpeg` | `attached_assets/IMG_0311_1754095638810.jpeg` | `""` | 1:1 |
| **Menu**: build your own | `DMP_CassidysPizza-141_1765505305799.jpg` | `attached_assets/DMP_CassidysPizza-141_1765505305799.jpg` | Create Your Own | 4:3 |
| Menu: Combination (featured) | `DMP_CassidysPizza-30_1765515566928.jpg` | `attached_assets/…-30_1765515566928.jpg` | Combination | 3:2 (square thumb on phone) |
| Menu: All Meat Combo | `DMP_CassidysPizza-47_1764471724156.jpg` | `attached_assets/…-47_1764471724156.jpg` | All Meat Combo | 3:2 |
| Menu: Vegetarian Combo | `DMP_CassidysPizza-42_1764472362090.jpg` | `attached_assets/…-42_1764472362090.jpg` | Vegetarian Combo | 3:2 |
| Menu: Italian Delight | `DMP_CassidysPizza-56_1764473364671.jpg` | `attached_assets/…-56_1764473364671.jpg` | Italian Delight | 3:2 |
| Menu: Chicken Delight | `DMP_CassidysPizza-65_1764473169170.jpg` | `attached_assets/…-65_1764473169170.jpg` | Chicken Delight | 3:2 |
| Menu: Veggie Delight | `DMP_CassidysPizza-78_1765510724214.jpg` | `attached_assets/…-78_1765510724214.jpg` | Veggie Delight | 3:2 |
| Menu: Pesto Lovers Delight | `DMP_CassidysPizza-88_1765510845461.jpg` | `attached_assets/…-88_1765510845461.jpg` | Pesto Lovers Delight | 3:2 |
| Menu: Bacon Supreme | `DMP_CassidysPizza-98_1765511527660.jpg` | `attached_assets/…-98_1765511527660.jpg` | Bacon Supreme | 3:2 |
| Menu: Mexican Combo | `DMP_CassidysPizza-110_1765511597564.jpg` | `attached_assets/…-110_1765511597564.jpg` | Mexican Combo | 3:2 |
| Menu: BBQ Chicken | `DMP_CassidysPizza-118_1765511701564.jpg` | `attached_assets/…-118_1765511701564.jpg` | BBQ Chicken | 3:2 |
| Menu: Buffalo Wings ×2 | `DMP_CassidysPizza-153_1765511808903.jpg` | `attached_assets/…-153_1765511808903.jpg` | Buffalo Wings - 5 Piece / Buffalo Wings - 10 Piece | 88 px square |
| Menu: Garlic Twists ×2 | `DMP_CassidysPizza-156_1765511843296.jpg` | `attached_assets/…-156_1765511843296.jpg` | Garlic Twists - Small 3 Piece / Garlic Twists - Large 6 Piece | 88 px square |
| Menu: Garlic Bread | `IMG_2246_1765514210576.jpg` | `attached_assets/IMG_2246_1765514210576.jpg` | Garlic Bread | 88 px square |
| Menu: Garlic Bread with Cheese | `IMG_22481_1765516470475.jpg` | `attached_assets/IMG_2248(1)_1765516470475.jpg` | Garlic Bread with Cheese | 88 px square |
| Menu: Bread Sticks | `DMP_CassidysPizza-160_1765511976244.jpg` | `attached_assets/…-160_1765511976244.jpg` | Bread Sticks | 88 px square |
| Menu: Oven-Baked Sandwich | `IMG_1195_1786825094299.jpg` | `attached_assets/IMG_1195_1786825094299.jpg` | Oven-Baked Sandwich | 132 px square |
| Menu: To Go Salad | `118309126_180076960192432_4116324367351435511_n_1751423225158.jpg` | `attached_assets/118309126_…_1751423225158.jpg` | To Go Salad | 132 px square |
| **Full Menu**: wide band | `474533146_1046839117460558_768154236630941124_n.jpg` | `attached_assets/474533146_1046839117460558_768154236630941124_n.jpg` | Delicious specialty combination pizza | 21:9 |
| Full Menu: appetizers | `o-9.jpg` | `attached_assets/o-9.jpg` | Delicious garlic bread appetizer | 4:3 |
| Full Menu: sandwiches | `89824890_134093721457423_1822418837748842496_n.jpg` | `attached_assets/89824890_134093721457423_1822418837748842496_n.jpg` | Fresh sandwich with salad | 4:3 |
| **About**: storefront print | `Cassidys-Pizza_0.jpg` | `attached_assets/Cassidy's Pizza_0.jpg` | Cassidy's Pizza restaurant exterior | native 480×374, **don't upscale** |
| About: press clipping | `family-owners.jpg` | `client/public/images/family-owners.jpg` | Cassidy's Pizza family owners | uncropped (it's a newspaper scan) |
| About: Good Times sticker | `e98bc7dd2632a9c5335b1703d996414d.jpeg` | `attached_assets/e98bc7dd2632a9c5335b1703d996414d.jpeg` | Cassidy's Pizza Logo *(see 05)* | 96–156 px |
| About: quality photo | `pizza-serving.jpg` | `client/public/images/pizza-serving.jpg` | Cassidy's Pizza employee serving fresh pizza | 4:5 |

## Optional performance pass (same images, smaller files)

These are the heaviest files relative to how big they're displayed. Re-exporting them (same picture, WebP or
compressed JPEG, `srcset`) is the biggest single speed win. It's optional and doesn't change content.

| File | Now | Displayed at | Suggested export |
|---|---|---|---|
| `Cassidys_logo_rgb_02.png` | 4186×3453, 638 KB | 128 px | 256 px wide PNG/WebP (~25 KB) |
| `Untitled_design(5)_….png` | 1000×1000, 333 KB | 66 px | 160 px PNG/WebP (~12 KB) |
| `CP2_1769180801705.jpg` (hero, LCP) | 929 KB | ≤ 560 px wide | 1120 px WebP q≈75 + 640 px variant |
| `IMG_0308_….jpeg` (merch tee) | 2017×1407, 863 KB | ≤ 400 px | 800 px |
| `IMG_6764.jpg` (arcade) | 745 KB | ≤ 560 px | 1120 px |
| `DMP_CassidysPizza-*` (10 pies) | ~300 KB each | ≤ 380 px | 760 px WebP |
