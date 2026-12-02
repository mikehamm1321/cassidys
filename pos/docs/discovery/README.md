# Discovery folder — what's here and how to fill it in

This folder is where we collect the real-world facts about Cassidy's that the new system is built on. Everything here is written for the owner, not for engineers.

| File or folder | What it's for | How to fill it in | Priority |
|---|---|---|---|
| `OWNER_QUESTIONNAIRE.md` | 25 questions about how the shop runs: tax, pricing rules, delivery, hardware, staff, payments. | Write your answer on the "Your answer:" line under each question. Start with the "Answer first" checklist at the top. "Use the default" is a fine answer. | Do first |
| `CURRENT_WORKFLOWS.md` | How each job is done today in SelbySoft (ringing up a pickup, sending a driver, closing the day...). | Fill in the numbered steps, tap counts and the "slow/annoying" and "must not change" lists. Add photos or screenshots. | Do second |
| `menu-template/` | Spreadsheet (CSV) files for your menu: categories, items, sizes and prices, toppings, specialty recipes, combos, coupons, hours and delivery zones. | Open each CSV in Excel or Google Sheets, replace the fake example rows with your real menu, export back to CSV. The `README.md` inside explains every column. | Do second |
| `screenshots/` | Photos and screenshots of SelbySoft screens, named by workflow (`counter-pickup-01.jpg`). | See the capture note at the top of `CURRENT_WORKFLOWS.md`. Create the folder if it doesn't exist yet. | As you go |
| `tickets/` | Photos of 30+ real kitchen tickets and receipts: halves, removals, combos, coupons, delivery. | Photograph the paper, save it here. | As you go |

Files we (the engineers) write from your answers, which you'll be asked to review later: `HARDWARE_INVENTORY.md`, `DATA_MIGRATION_PLAN.md`, `POS_REQUIREMENTS.md`, and `../specifications/MENU_PRICING_SPEC.md` (the pricing rulebook built from the questionnaire and the menu files).

Tips:
- Partial answers today beat perfect answers next month. Anything left blank gets a clearly labeled default, and nothing goes live with a default you haven't approved.
- If typing is slow, a phone video of you walking through a screen, or a phone call, works just as well. Write "show me" in the blank.
- Nothing in this folder is secret, but don't paste card numbers, passwords or employee Social Security numbers anywhere in it.
