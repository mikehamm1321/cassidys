/**
 * What each report figure and panel means, in plain words, for the small (i) beside its
 * heading. The rules are docs/specifications/REPORTS.md; keep each text to a line or two. A
 * panel or figure names its entry by key, so a misspelt key fails the type check.
 */
export const DEFINITIONS = {
  // The day's sales (summary and trend headline)
  netSales: 'Gross sales minus discounts, before tax and fees. Shares and averages use net.',
  grossSales: 'What the menu prices of everything sold add up to, before discounts.',
  discounts: 'Coupons, deals and manual discounts given, as positive amounts.',
  tax: 'Sales tax charged on the orders.',
  deliveryFees:
    'Fees charged for delivery. A service fee is not counted here. Shown with the sales, not in net.',
  orders:
    'Orders sent to the kitchen on these business dates. Cancelled orders and drafts are left out.',
  averageTicket: 'Net sales divided by orders, rounded to the nearest cent.',
  itemsPerOrder: 'Items on the order lines divided by orders, to two decimals.',
  // RPT-R56: refunds on screen (Q-128) and what the figures are compared with.
  netAfterRefunds: 'Net sales minus the money given back on these dates.',
  compareWith:
    'Days before: the same number of days just before. Last 4 weeks: the average of the same weekdays, a week with no sales left out. Last year: 52 weeks back, Friday against Friday.',

  // Sales
  byChannel:
    'Where the order was taken: counter, phone, AI phone or web. Share is its part of net sales.',
  byOrderType: 'Pickup, delivery or dine-in. Share is its part of net sales.',
  dayparts:
    'Parts of the business day by the time each order was sent. Late runs until the business day ends.',
  coupons:
    'Each coupon or discount: how often it was used, what it gave away, and the average ticket with it against without it.',
  salesByHour: 'Net sales by the hour each order was sent, in the shop’s time zone.',
  channels: 'Net sales and average ticket for each channel and order type together.',
  salesByDay: 'Net sales each business day, beside the same days just before in grey.',
  busyTimes: 'Orders by the weekday and hour they were sent. Darker is busier.',
  hourByHour:
    'Each hour with orders, by the time each order was sent, split into its two half hours: by menu group and order type, then tickets by order type. A range adds the same hours together.',

  // Menu
  productMix: 'Every item and size sold: quantity, gross, discounts, net and share of net sales.',
  menuGroups:
    'Sales by the menu’s groups. A half-and-half pizza is counted in its own pizza’s group.',
  pizzas:
    'Each specialty and build your own. A half-and-half counts as half of each pizza (a third as a third).',
  toppings:
    'How many times each topping went on a pizza, in whole pizzas. A half topping is 0.5. Removed is counted apart.',
  items: 'The product mix with its share of units as well as of net sales.',
  otherChoices:
    'Crust, sauce, cheese, drink flavour, dressing, wing style and sandwich extras. Came with it: the item’s own choice, left as it comes (part of the times). Taken off is counted apart.',
  whatSells: 'Net sales after discounts by menu category, then pizzas by size.',
  topToppings:
    'Times each topping went on a pizza, not crust, sauce or cheese choices. A half counts as half.',

  // Kitchen and delivery times
  kitchenTime:
    'From the moment an order is sent to the kitchen until it is marked Ready. The middle time, and the time 9 in 10 orders were within.',
  kitchenByHour:
    'The middle kitchen time of the orders sent in each hour, from sent until marked Ready.',
  doorToDoor:
    'From sent to the kitchen until the driver marks the order delivered. The middle time.',
  lateDeliveries:
    'Deliveries that took longer than the late-delivery time in Settings (45 minutes unless changed), from sent to the kitchen to delivered.',
  onTheRoad: 'From the driver leaving the shop until the order is delivered. The middle time.',
  serviceDrivers: 'Deliveries each driver marked delivered, with their middle times.',

  // Deliveries
  deliveries: 'Counted orders of the delivery type.',
  deliverySales:
    'Net sales of delivery orders, after discounts and before tax and fees, and their share of all net sales.',
  onTime:
    'Delivered by the time the customer was promised. An order not delivered yet, or with no promised time, is not counted.',
  averageLateness: 'The average minutes after the promised time, for the late deliveries only.',
  lateList: 'Delivered after the promised time, the most minutes late first, 100 at most.',
  byDriver:
    'Trips are the runs a driver went out on. On the road is from leaving the shop to delivered; door to door is from sent to delivered.',
  byZone: 'The delivery zone recorded with each order.',
  byDistance: 'Straight-line miles from the shop to the delivery address.',
  deliveriesByHour: 'Deliveries by the hour each order was sent.',

  // Loss prevention
  cancelledOrders: 'Orders cancelled after they were sent, as a share of sent orders.',
  refunds: 'Money given back on these dates, whatever day the order was.',
  paymentsUndone: 'Payments taken off an order after they were recorded.',
  byEmployee:
    'Orders each person sent, and the cancellations, undone payments, refunds and No Sale presses they made.',
  whyCancelled: 'Orders cancelled after they were sent, by the reason chosen.',
  howPaid:
    'Payments recorded on these days, after undone payments and refunds. Tips are not included.',

  // Customers
  customersOrdered: 'Customers with a saved record who ordered in these dates.',
  newCustomers: 'Customers whose first order ever was in these dates.',
  returningCustomers: 'Customers who had ordered before these dates.',
  noCustomer: 'Orders with no saved customer on them.',
  bestCustomers: 'The 20 customers who spent the most in these dates, after discounts.',
  howOften: 'Saved customers by how many orders they placed in these dates.',
  stoppedOrdering:
    'Ordered at least twice in the 90 days before these dates, and not at all in them.',

  // Labor and exports
  labor:
    'Time-clock hours at each person’s pay rate (overtime 1.5 times, double time 2 times) against net sales. Hours with no rate are not costed.',
  laborByHour:
    'Labor cost against net sales for each hour or quarter-hour of the shop’s day, added up over the dates. Labor % is labor divided by net sales; an hour above the target is marked.',
  laborSchedule:
    'Published planned time against time-clock time, by day and person. A plan has no meal breaks, so a planned 8-hour shift worked with a 30-minute meal shows 30 minutes under.',
  laborOvertime:
    'The workweek’s hours so far, and projected by adding the published plan’s time still ahead, split into regular, overtime and double time as payroll would.',
  timeEdits:
    'Every change a manager made to a time-clock punch, with the shift before and after and the reason given.',
  exceptions:
    'Events the POS recorded that a manager may want to look at. A high rate is a reason to ask, not a finding.',
  exceptionRates:
    'Each person’s events per 100 orders taken, against the shop’s median. Above usual means at least 3 events and at least twice the median.',
  discountsTable: 'Each kind of discount and its label: times used, orders, and the amount given.',
  profitPlus:
    'What sold each day by item and size, with toppings, for ProfitPlus to work out what was used.',
  journal: 'One balanced journal entry per day for the bookkeeper.',
  till: 'The cash counted in the register: the opening till at the start of the day, the closing till left for the next day. Difference is closing minus opening. Typed on Daily close.',
} as const;

export type DefinitionKey = keyof typeof DEFINITIONS;
