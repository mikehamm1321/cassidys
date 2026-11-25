# Kitchen printers and the driver's receipt

Owner, 2026-11-14 (Q-73): "6 terminals, the latest star thermal printers probably USB ... 3
kitchen printers: 1 pizza make line, 1 delivery drivers, and 1 for appetizers. 2 receipt
printers for carryout and dine in up front. the delivery drivers receipts should have all the
items ordered, the customer info/address, total amount, cash/credit, and notes. for now no KDS
screens."

## Stations

Three paper stations (mode `PAPER`, no kitchen screen), loaded from the printer file
(`pnpm hub:setup printers --file ...`; example: `packages/database/seed/shop-hardware.example.json`):

| Station | Prints | Default routes (menu category ids) |
| --- | --- | --- |
| Appetizers | every food that is not a pizza | `appetizers`, `salads`, `sandwiches`, `sides` |
| Make line | pizzas | `pizza`, `specialty_pizza` |
| Drivers | the driver's receipt for every delivery order | none needed |

Drinks (`drinks`, Beverages) have no route and no `kitchenStation`: they print only on the
customer receipt and the driver's receipt.

### When a line has no route

A line never stops an order for lack of a route. In order:

1. A route (`ITEM`, `CATEGORY` or `ALL`) on a station that is turned on.
2. Beverages (category `drinks`) or a category whose `kitchenStation` is `none`: no kitchen
   ticket. A blank `kitchenStation` is not a marker: that food still prints.
3. The station whose name matches the category's `kitchenStation` (`make_line` matches
   "Make line"; case, spaces and dashes do not matter).
4. Otherwise the first station in the printer file (Appetizers in the shop's file).

Two cases still refuse to send, so the fault is seen and fixed: no kitchen station is turned on
(R-01), or kitchen stations are turned on but none has a route (routing was never loaded).

The menu's `kitchenStation` values today are `make_line`, `fryer` and `cold`: only `make_line`
names a station. Sandwiches say `make_line` in the menu; the shop's file routes them to
Appetizers (the owner's "every other food item"). Confirm with the owner.

## The driver's receipt

The station named **Drivers** (any case) prints it, through the same durable, idempotent print
queue as kitchen tickets (job key `order/station/revision`, linked to a production ticket so a
reprint from the print manager and the privacy erasure both reach it). Contents, in order:

- `DRIVER RECEIPT`, `DELIVERY #142` (double size), ordered, scheduled, promised and sent times;
- the customer's name and phone, the address in double size, the address's delivery notes;
- every item with its modifiers and notes, drinks too, with the hub's prices;
- subtotal, discounts, each fee, tax, total;
- the payment status, each recorded payment as Cash or Credit, then `COLLECT $x` (double size,
  inverted; the hub's balance due) or `PAID: CASH|CREDIT` and `NOTHING TO COLLECT`;
- the order note.

It prints when the delivery order is sent to the kitchen (a scheduled order: with its morning
paper). A later change prints a new copy headed `*** CHANGED: USE THIS ONE ***` only when what
the driver reads changed (address, food, total, payments); a status change prints nothing. A
cancelled order prints `*** CANCELLED: DO NOT DELIVER ***` (only when the shop turns cancel tickets on: owner's note 4, 2026-11-25, a cancel prints nothing by default; `locations.settings.cancelTickets`), and an order changed to pickup
`*** NO LONGER A DELIVERY ***`; neither slip carries the customer's details.

Customer details are personal data: they are printed only here and never logged. The kitchen's
own copy of the order (`production_events`) carries no customer details. No card data exists
(ADR-0014): the POS records Cash or Credit only.

A payment recorded, undone or corrected before the driver leaves (not yet out for delivery)
prints a new CHANGED copy with the hub's payment list: the payment write asks for it
(`order.paper_due`), and the worker prints it once the payment has committed. A scheduled
delivery whose morning paper printed still gets a new copy for a new address or a switch to
pickup. A reprint from the print manager rebuilds the slip from the order and its payments as
they are now (a copy cleared by an erasure stays cleared).

Slip records are paper only: their production tickets are written as done, so they never
count as kitchen work (the promise-time load, `activeKitchenOrderCount`).

With the Drivers station off, a delivery still goes to the kitchen; the printer status turns
red: "N deliveries have no driver's receipt". With both food stations off the slip still
prints, but a live hub refuses to send food with no kitchen station on (R-01), as before.

Erasing a customer clears every stored slip of their orders and its reprints; a slip still
waiting to print is called off (FAILED, `CUSTOMER_ERASED`, checked as not needed).

## Printers: what works today

- **Network (LAN) Star or Epson printers**: raw bytes on TCP port 9100, profiles `escpos`,
  `star-line`, `starprnt`, `star-graphic`. Receipt printers must be network printers: a
  terminal's receipt printer is the printer its cash drawer hangs on, and a drawer opens only
  over TCP.
- **USB printers**: only when plugged into the hub PC, as a local Windows queue
  (`"transport": "WINDOWS"`, `"queueName"`), printed RAW through the Windows spooler. Fine for a
  kitchen printer near the hub; never a receipt printer, never a cash drawer.
- **Not supported**: a USB printer plugged into a terminal (terminals are browsers; the hub
  cannot reach their USB ports), a shared Windows printer (`\\server\queue`, refused), Star
  status and paper-out reporting (Q-08), any Star driver or SDK. The Star profile and column
  width must be confirmed on the real model with a test print.
