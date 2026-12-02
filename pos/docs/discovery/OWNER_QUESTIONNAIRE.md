# Owner Questionnaire — Cassidy's POS

**Who this is for:** Michael (owner). No technical knowledge needed.
**What it is:** 25 questions about how your shop runs today. Your answers tell us how to build the new system so it matches real life instead of our guesses.

You can answer these in any order. Partial answers are fine. "I don't know, use the default" is a valid answer for every question. If something is easier to explain on the phone or by showing us a screen, write "show me" and we'll set up a quick walkthrough. Each question has a code like **Q-01**; keep that code next to your answer so we can copy it back into our tracking list. Write your answers right in this file, in an email, or on paper — whatever is fastest for you.

---

## Answer first (these unblock the earliest work)

These eight questions block the first things we build. Even a rough answer helps.

- [ ] **Q-01** Store address, time zone and sales-tax rate
- [ ] **Q-02** How you price a topping on half a pizza
- [ ] **Q-03** How you price a half-and-half specialty pizza
- [ ] **Q-04** How you count toppings, and what happens when a customer swaps or removes one
- [ ] **Q-05** Which coupons and specials you run, and whether they can be combined
- [ ] **Q-06** Delivery fees, zones and minimums
- [ ] **Q-08** Your current computers, printers and cash drawers
- [ ] **Q-16** Which kitchen stations you have and what prints where

Everything else can wait a few weeks.

---

## Store basics & tax

### Q-01 — Where is the store, and what is your sales-tax rate?

**The question:** What is the full street address of the shop (each shop, if more than one)? What time zone are you in? What exact sales-tax rate do you charge on food you prepare (for example 9.25%)? If you have a recent receipt, the rate printed on it is perfect.

**Why we need it:** Every receipt, report and end-of-day total depends on the right tax rate and the right clock.

**Example answer:** "123 Main St, Watsonville, CA 95076. Pacific time. We charge 9.25% on all food. Here's a photo of a receipt."

**Default if unanswered:** Pacific time; tax set to 0% as a placeholder (the system will not go live with this).

**Your answer:** ______________________________________________

---

### Q-14 — When does your business day end?

**The question:** If an order comes in at 12:30 at night, does it count toward "today" or "tomorrow"? What time do you consider the day officially over for reports and cash counts?

**Why we need it:** Daily reports, order numbers and cash drawer counts all need to agree on when one day ends and the next begins.

**Example answer:** "We close at 11 pm but sometimes finish orders at midnight. Anything before 4 am belongs to the day before."

**Default if unanswered:** The business day ends at 4:00 am local time.

**Your answer:** ______________________________________________

---

### Q-15 — How should order numbers work?

**The question:** Do your order numbers start over every day (so the first order each morning is #1) or keep counting up forever? Is there a number you want to start at?

**Why we need it:** Staff and customers call out orders by number; we want the numbers to feel the same as today.

**Example answer:** "They start over each day at 1. Kitchen likes short numbers."

**Default if unanswered:** Numbers start over at 1 at the start of each business day.

**Your answer:** ______________________________________________

---

### Q-20 — How busy does it get?

**The question:** On a normal weeknight, roughly how many orders per hour? On a Friday night at the peak? Of those, about what share is delivery, pickup and dine-in? What is your average order total?

**Why we need it:** We test the system against your real rush so it never slows down on a Friday night.

**Example answer:** "Tuesday: maybe 20 an hour. Friday 5–8 pm: 60–70 an hour. About 60% delivery, 35% pickup, 5% dine-in. Average ticket is around $38."

**Default if unanswered:** We plan for 60 orders per hour at peak, 60% delivery.

**Your answer:** ______________________________________________

---

## Menu & pricing policies

### Q-02 — How do you charge for a topping on half a pizza?

**The question:** If pepperoni costs $2.00 on a whole large pizza, what do you charge when it goes on only the left half: $1.00 (half) or $2.00 (full)? Do you ever split a pizza into thirds or quarters?

**Why we need it:** This rule runs on almost every pizza order, so it has to be right from day one.

**Example answer:** "Half a topping is half price. We only do halves, never thirds or quarters."

**Default if unanswered:** Half a topping costs half the whole price, rounded up to the nearest cent. Whole, left and right only.

**Your answer:** ______________________________________________

---

### Q-03 — How do you price a half-and-half specialty pizza?

**The question:** A customer wants half Combination and half Veggie on one large. The Combination is $21.49 and the Veggie is $20.49. What do you charge: the higher price ($21.49), the average of the two ($20.99), or half of each added together?

**Why we need it:** Half-and-half pizzas are common and the three methods give different totals.

**Example answer:** "We charge whichever half is more expensive."

**Default if unanswered:** The higher-priced half sets the price. Extra toppings on either half are charged at half-topping prices.

**Your answer:** ______________________________________________

---

### Q-04 — How do you count toppings, swaps and removals?

**The question:** Four related questions:
1. If you sell a "Large 3-topping for $19.99", does "double pepperoni" count as one topping or two?
2. If a customer orders a Combination pizza with no olives, do they get any money off?
3. If they swap the olives for mushrooms, is that free? What if they swap for something pricier, like chicken?
4. Do you have "cheap" and "premium" toppings that are priced differently?

**Why we need it:** These rules decide the price of every customized pizza and every specialty.

**Example answer:** "Double counts as two. No money off for leaving something off. Swap for a regular topping is free; swap for a premium topping costs the difference. Premium toppings are chicken, bacon and artichoke."

**Default if unanswered:** Double counts as two toppings. No credit for removing a topping. A swap is free only for a topping of the same or lower price group.

**Your answer:** ______________________________________________

---

## Coupons & specials

### Q-05 — What coupons and specials do you run, and can they be combined?

**The question:** Please list every coupon, special and deal you run today (name, what it does, any day/time limits, any limits like "pickup only"). Can a customer use two coupons on one order? Can a coupon be used on top of a combo deal?

**Why we need it:** We build each deal into the system, and the combining rules decide the final price when two deals touch the same order.

**Example answer:** "Lunch special Mon–Fri 11–2: small 1-topping + salad for $9.99. $5 off any order over $25 (mailer coupon). Two large 1-toppings for $27.99. Only one coupon per order. Coupons don't apply to combos."

**Default if unanswered:** One coupon per order, plus any automatic deals (like a lunch special). No line gets discounted twice.

**Your answer:** ______________________________________________

---

## Delivery & drivers

### Q-06 — What are your delivery fees, zones and minimums?

**The question:** What do you charge for delivery? Does it change by distance or neighborhood? Is there a minimum order for delivery? Do you charge sales tax on the delivery fee? If you have a delivery map or a list of streets you serve, a photo of it is ideal.

**Why we need it:** The system must quote the right fee and refuse addresses you don't deliver to.

**Example answer:** "$3 inside town, $4.50 to the outer area, $15 minimum. We don't tax the fee. Here's a photo of the zone map by the phone."

**Default if unanswered:** Flat $3.00 fee, $15 minimum, fee not taxed.

**Your answer:** ______________________________________________

---

### Q-18 — How are drivers paid and how do they settle cash?

**The question:** Are drivers paid hourly plus something per delivery, or mileage? How much cash does a driver take at the start of a shift to make change (their "bank")? At the end of a run or shift, how do they hand in cash and tips today?

**Why we need it:** The driver cash-out screen must match how you already settle up, and California requires reimbursing drivers for using their own car.

**Example answer:** "Hourly plus $1.50 per delivery. Each driver starts with $20. At the end of the night they count out what they owe minus their tips and reimbursement."

**Default if unanswered:** Per-delivery reimbursement (amount set later); $20 bank per driver.

**Your answer:** ______________________________________________

---

## Kitchen & printing

### Q-16 — Which kitchen stations do you have, and what prints where?

**The question:** Walk us through your kitchen: make line, oven, cut table/expo, fryer (wings), salad station? When an order comes in, which station gets a paper ticket, and what is on it? Do you want paper tickets, a screen (a "KDS", a kitchen display screen showing orders), or both?

**Why we need it:** Each item has to go to the right place, and the ticket layout has to match how your cooks read it.

**Example answer:** "Pizzas print at the make line. Wings and breadsticks print at the fryer. The counter gets a full copy. No screens today but we'd try one at the cut table."

**Default if unanswered:** One make-line printer and one counter/expo printer; everything paper.

**Your answer:** ______________________________________________

---

## Hardware & network

### Q-08 — What computers, printers and cash drawers do you have today?

**The question:** How many order-taking computers (and what kind: Windows? how old?). How many kitchen printers, and the exact model printed on the label (for example "Star TSP143IIIU")? Are they plugged in with a USB cable or a network cable? How many cash drawers? How does the internet reach the kitchen (Wi-Fi? cables?). Photos of each device's label and the back of your router are the fastest way to answer.

**Why we need it:** The printers in particular need exact models; some Star printers speak a different "language" and we must know before we write the printing code.

**Example answer:** "3 Windows PCs at the counter. 2 Star TSP100 printers in the kitchen on USB, 1 receipt printer at the counter. 2 cash drawers. Internet comes in by the office; the kitchen is on Wi-Fi. Photos attached."

**Default if unanswered:** We assume 3 terminals, 2 kitchen printers and 1 receipt printer.

**Your answer:** ______________________________________________

---

## Payments & tips

### Q-09 — When the internet goes down, do you take cards?

**The question:** If the internet drops during a rush, should the system switch to cash only, or should it try to take card payments anyway (with the risk that a card is declined later and you don't get paid)?

**Why we need it:** It decides what the cashier screen does the moment the connection drops.

**Example answer:** "Cash only. We've been burned before."

**Default if unanswered:** Cash only while the internet is down.

**Your answer:** ______________________________________________

---

### Q-10 — How do tips work?

**The question:** At the counter, should the card reader ask for a tip? For delivery, does the driver carry a card reader to the door, or do tips get added later? Are tips pooled or kept by the person who earned them? Do you pay card tips in full (no card-fee deduction)?

**Why we need it:** Tip prompts, driver cash-out and payroll all depend on this.

**Example answer:** "Yes, tip prompt at the counter. Drivers carry a reader. Each person keeps their own tips. We pay card tips in full."

**Default if unanswered:** Tip prompt on the card reader; delivery tips taken at the door or added by the driver; tips paid in full.

**Your answer:** ______________________________________________

---

### Q-17 — Do you charge any extra fees?

**The question:** Do you add a service fee, a card surcharge, or offer a cash discount? (California has rules on how these must be shown on menus and receipts.)

**Why we need it:** Fees change the total and have to be displayed a specific way to stay legal.

**Example answer:** "No fees. Just delivery."

**Default if unanswered:** No extra fees.

**Your answer:** ______________________________________________

---

### Q-23 — Who should sign off on payment code before it goes live?

**The question:** Before the system takes real card payments, someone should review the payment-related work. Is that you, or would you like to hire an outside reviewer?

**Why we need it:** Card payments are the one place we want a second set of eyes before go-live.

**Example answer:** "Me, plus whatever automated review you run. If it's cheap, I'm open to a hired reviewer."

**Default if unanswered:** Owner review plus automated review.

**Your answer:** ______________________________________________

---

### Q-24 — Do you sell gift cards?

**The question:** Do you sell gift cards today? Are there cards out there with balances that need to carry over to the new system?

**Why we need it:** Carrying over balances needs planning; if you don't sell them, we can skip this for now.

**Example answer:** "We sell paper gift certificates at Christmas. Maybe $400 outstanding."

**Default if unanswered:** Gift cards wait until after go-live.

**Your answer:** ______________________________________________

---

## Staff & permissions

### Q-07 — Which actions need a manager?

**The question:** How big a discount can a cashier give on their own before a manager has to approve it? Which other actions should need a manager code — voiding an item already sent to the kitchen, refunds, opening the drawer without a sale, changing a price?

**Why we need it:** The system asks for a manager PIN (a short secret number) at the moments you choose; too many prompts slow staff down, too few invite mistakes.

**Example answer:** "Cashiers can give up to 10% or $5. Anything more, voids after the ticket prints, refunds and no-sale drawer opens need a manager."

**Default if unanswered:** Over 10% or over $5 needs a manager. Voids after sending to the kitchen, refunds and no-sale drawer opens need a manager.

**Your answer:** ______________________________________________

---

## Phone agent & online

### Q-12 — How does the phone agent work today?

**The question:** You have an AI phone agent that takes orders. Who built it and where does its code live? How do its orders get into SelbySoft right now (we believe it drops a file into a folder — which folder, and can you send a sample file)? Do your phone lines run through Twilio (a phone service that could also give us caller ID)?

**Why we need it:** We will connect the phone agent to the new system and use the phone line for caller ID.

**Example answer:** "Built by a contractor, code is in a GitHub account. It writes XML files to C:\SP1\Import. Yes, the lines go through Twilio."

**Default if unanswered:** We assume Claude + LiveKit + Twilio and an XML drop folder.

**Your answer:** ______________________________________________

---

### Q-19 — Where should the online pieces run, and what monthly budget?

**The question:** Some parts (online ordering, off-site backups, reports you can see from home) need to run on a rented server in the cloud. Do you have a preference for a provider? What monthly budget is comfortable?

**Why we need it:** It decides which provider we set up and how much we can run there.

**Example answer:** "No preference. Keep it under $100 a month."

**Default if unanswered:** We'll propose a provider and budget for your approval before the online work starts.

**Your answer:** ______________________________________________

---

### Q-22 — What is your website, and do you have online ordering today?

**The question:** What is your website address? Do you take online orders now, and through which company? Who manages the website?

**Why we need it:** We'll put online ordering at an address under your domain and move you off any third-party fees.

**Example answer:** "cassidyspizza.example. We use a third-party ordering site that charges 8%. My nephew manages the site."

**Default if unanswered:** We create a new address like order.your-domain.

**Your answer:** ______________________________________________

---

## Inventory, accounting & payroll

### Q-13 — What is ProfitPlus, and how should data move between it and the POS?

**The question:** You use ProfitPlus for inventory and recipes. Is it a spreadsheet, a program on a computer, or a website? What goes into it today (sales? usage?) and how do you enter that? What would you like to come out of the new POS automatically?

**Why we need it:** We want to feed it sales and usage without you retyping anything.

**Example answer:** "It's a program on the office PC. Every week I type in sales by item from the SP1 report."

**Default if unanswered:** We export and import plain spreadsheet files (CSV).

**Your answer:** ______________________________________________

---

### Q-21 — What accounting system do you (or your accountant) use?

**The question:** QuickBooks Online? Desktop? Something else? What does your accountant want from you each month, and in what form?

**Why we need it:** The daily sales summary should land in your books with as little typing as possible.

**Example answer:** "QuickBooks Online. My bookkeeper wants a monthly sales and tax summary."

**Default if unanswered:** A spreadsheet (CSV) export of daily sales and tax.

**Your answer:** ______________________________________________

---

### Q-25 — How many employees, and how do you handle time clock and payroll?

**The question:** How many people work for you? How do they clock in and out today? Who runs payroll (a service, your accountant, you)? Do you need the system to track meal and rest breaks?

**Why we need it:** The login screen doubles as a time clock, and California break rules need tracking.

**Example answer:** "14 employees. They clock in on SP1. Payroll is through a payroll service. Yes, track breaks."

**Default if unanswered:** Basic clock in/out with a payroll spreadsheet export.

**Your answer:** ______________________________________________

---

## Migration from SelbySoft

### Q-11 — Can SelbySoft export your customers and history?

**The question:** Can SP1 export a list of your customers (names, phones, addresses), past orders and gift card balances? Have you ever done an export? Can you ask SelbySoft support for one and send us the file?

**Why we need it:** On day one, caller ID should recognize your regulars and know their last order. That only works if we can bring the data over.

**Example answer:** "Never tried. I'll call SelbySoft and ask."

**Default if unanswered:** We assume a spreadsheet (CSV) export is possible; if it isn't, we'll plan a manual approach.

**Your answer:** ______________________________________________

---

## When you're done

Send this file back (or your notes) any way you like. We'll copy each answer into our tracking list under its Q-code, and we'll flag anything we need to follow up on. Thank you!
