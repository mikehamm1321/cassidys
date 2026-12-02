import type { QuoteOk } from '@cassidys/contracts';
import { add, cents, subtract, sum, type Cents } from '../money/cents';

/**
 * M9-T10 (Q-21 default: CSV journal): one balanced journal entry per business date for the
 * bookkeeper (QuickBooks Online's journal import layout). An entry records what *changed*
 * that business day, so a day already imported never changes afterwards:
 *
 * - **Orders:** each order's money state at the end of the day minus at its start. An order
 *   counts once sent and until cancelled, at its saved prices (never repriced): gross sales
 *   by tax category, discounts, fees, sales tax, and what is still owed. An order sent and
 *   paid on Monday and cancelled on Tuesday shows its sale on Monday and the reversal on
 *   Tuesday; a payment on Tuesday for Monday's order clears Monday's "unpaid" on Tuesday.
 * - **Money:** the hub's internal ledger for that day (cash and card payments, card tips,
 *   tip payouts from the drawer, cash count differences, the drawer's opening count),
 *   mapped to journal accounts. Moves between the shop's own cash (drawer to driver and
 *   back) net to nothing. A payment's order amount is not posted directly: it lowers what
 *   that order owes.
 *
 * What an order owes is "Unpaid orders" while positive; money beyond what it owes (paid on
 * an order since cancelled, or paid twice) is "Customer credits" for a refund or review.
 * Every entry balances, or it is refused with the order that broke it.
 */

export type JournalAccount =
  | 'CASH'
  | 'CARD_CLEARING'
  | 'CARD_CLEARING_TEST'
  | 'CARD_TERMINAL'
  /**
   * ADR-0019: credit the shop gave a customer and the customer spent on an order. Not money
   * received; not CUSTOMER_CREDITS (money taken beyond what an order owes).
   */
  | 'CUSTOMER_CREDIT_REDEEMED'
  | 'UNPAID_ORDERS'
  | 'DISCOUNTS'
  | 'REFUNDS'
  | 'CASH_OVER_SHORT'
  | 'SALES'
  | 'DELIVERY_FEES'
  | 'SERVICE_FEES'
  | 'SALES_TAX'
  | 'TIPS_PAYABLE'
  | 'CUSTOMER_CREDITS'
  | 'OPENING_EQUITY';

/** Default account names until the bookkeeper names theirs (Q-21). No colons: QuickBooks reads one as a sub-account. */
export const DEFAULT_JOURNAL_ACCOUNTS: Readonly<Record<JournalAccount, string>> = {
  CASH: 'Cash on hand',
  CARD_CLEARING: 'Card payments clearing (Stripe)',
  CARD_CLEARING_TEST: 'Card payments clearing (Stripe TEST - not real money)',
  CARD_TERMINAL: 'Card payments (shop card terminal)',
  CUSTOMER_CREDIT_REDEEMED: 'Customer credit redeemed',
  UNPAID_ORDERS: 'Unpaid orders',
  DISCOUNTS: 'Discounts given',
  REFUNDS: 'Refunds given',
  CASH_OVER_SHORT: 'Cash over and short',
  SALES: 'Sales',
  DELIVERY_FEES: 'Delivery fee income',
  SERVICE_FEES: 'Service fee income',
  SALES_TAX: 'Sales tax payable',
  TIPS_PAYABLE: 'Card tips payable',
  CUSTOMER_CREDITS: 'Customer credits (refund or review)',
  OPENING_EQUITY: 'Opening balance equity',
};

export type JournalQuote = Pick<
  QuoteOk,
  'lines' | 'fees' | 'subtotalCents' | 'discountCents' | 'feeCents' | 'taxCents' | 'totalCents'
>;

/** An order's money at one moment. `quote` is required while the order counts. */
export interface OrderMoneyState {
  /** Sent and not cancelled. */
  counted: boolean;
  quote: JournalQuote | null;
  /** Order amount the shop keeps so far: paid minus refunded (tips excluded). */
  paidCents: number;
  /**
   * M6-T09: order amount given back by card refund so far (already out of paidCents). While
   * the order counts it is a refund given (like a late discount), so nothing becomes owed.
   */
  refundedCents?: number;
}

export interface OrderChange {
  id: string;
  before: OrderMoneyState;
  after: OrderMoneyState;
}

/** Where a ledger entry came from, for the line's description. */
export type MoneySource =
  | 'DRAWER_OPEN'
  | 'BANK_ISSUED'
  | 'CASH_CAPTURED'
  | 'CASH_HANDED_IN'
  | 'CARD_CAPTURED'
  | 'CARD_TIP_EARNED'
  | 'CARD_TIP_PAID'
  | 'CASH_VARIANCE'
  | 'REVERSAL'
  | 'CARD_REFUNDED'
  | 'COUNTER_CASH_RECORDED'
  | 'EXTERNAL_CARD_RECORDED'
  | 'TENDER_REVERSED'
  | 'TENDER_CORRECTED'
  | 'TENDER_REFUNDED'
  /** ADR-0019: an order paid with the credit on its customer's file. */
  | 'CUSTOMER_CREDIT_RECORDED';

/** One internal-ledger posting of the day, mapped (positive = debit). Order amounts are not here. */
export interface MoneyPosting {
  account: Exclude<
    JournalAccount,
    | 'SALES'
    | 'DISCOUNTS'
    | 'REFUNDS'
    | 'DELIVERY_FEES'
    | 'SERVICE_FEES'
    | 'SALES_TAX'
    | 'UNPAID_ORDERS'
  >;
  cents: number;
  source: MoneySource;
  /** The ledger transaction, to count entries once. */
  transactionId: string;
}

export interface JournalLine {
  account: JournalAccount;
  /** Sales lines: the tax category. */
  taxCategoryId?: string;
  debitCents: number;
  creditCents: number;
  memo: string;
}

export interface JournalEntry {
  date: string;
  number: string;
  lines: JournalLine[];
}

export class JournalUnbalancedError extends Error {
  constructor(
    message: string,
    readonly orderId?: string,
  ) {
    super(message);
    this.name = 'JournalUnbalancedError';
  }
}

type Key = string; // account, or "SALES:<tax category>"

/** The day's entry, or null when nothing changed. */
export function dailyJournal(
  date: string,
  orders: readonly OrderChange[],
  money: readonly MoneyPosting[],
): JournalEntry | null {
  const totals = new Map<Key, Cents>();
  const orderCount = new Map<Key, Set<string>>();
  const sources = new Map<Key, Map<MoneySource, Set<string>>>();
  const post = (key: Key, amount: Cents) => {
    totals.set(key, add(totals.get(key) ?? cents(0), amount));
  };

  for (const o of orders) {
    const before = state(o.id, o.before);
    const after = state(o.id, o.after);
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const delta = subtract(after.get(key) ?? cents(0), before.get(key) ?? cents(0));
      if (delta === 0) continue;
      post(key, delta);
      const seen = orderCount.get(key) ?? new Set<string>();
      seen.add(o.id);
      orderCount.set(key, seen);
    }
  }
  for (const m of money) {
    post(m.account, cents(m.cents));
    const bySource = sources.get(m.account) ?? new Map<MoneySource, Set<string>>();
    const ids = bySource.get(m.source) ?? new Set<string>();
    ids.add(m.transactionId);
    bySource.set(m.source, ids);
    sources.set(m.account, bySource);
  }

  const lines: JournalLine[] = [...totals]
    .filter(([, c]) => c !== 0)
    .map(([key, c]) => {
      const [account, tax] = key.split(':') as [JournalAccount, string | undefined];
      return {
        account,
        ...(tax === undefined ? {} : { taxCategoryId: tax }),
        debitCents: c > 0 ? c : 0,
        creditCents: c < 0 ? subtract(cents(0), c) : 0,
        memo: memoFor(account, c, orderCount.get(key)?.size ?? 0, sources.get(account)),
      };
    })
    .sort(
      (a, b) =>
        ORDER.indexOf(a.account) - ORDER.indexOf(b.account) ||
        (a.taxCategoryId ?? '').localeCompare(b.taxCategoryId ?? ''),
    );
  if (lines.length === 0) return null;
  const debits = sum(lines.map((l) => cents(l.debitCents)));
  const credits = sum(lines.map((l) => cents(l.creditCents)));
  if (debits !== credits)
    throw new JournalUnbalancedError(
      `The ${date} entry does not balance: debits ${String(debits)}, credits ${String(credits)}`,
    );
  return { date, number: `POS-${date.replaceAll('-', '')}`, lines };
}

/**
 * An order's postings at one moment (positive = debit). They always sum to minus what was
 * paid, so the day's change plus the payments' ledger postings balances.
 */
function state(orderId: string, s: OrderMoneyState): Map<Key, Cents> {
  const out = new Map<Key, Cents>();
  const put = (key: Key, c: Cents) => {
    out.set(key, add(out.get(key) ?? cents(0), c));
  };
  const neg = (c: Cents) => subtract(cents(0), c);
  let owed = subtract(cents(0), cents(s.paidCents));
  if (s.counted) {
    const q = s.quote;
    if (q === null)
      throw new JournalUnbalancedError(`Order ${orderId} counts but has no saved prices`, orderId);
    const gross = sum(q.lines.map((l) => cents(l.extendedCents)));
    const fees = sum(q.fees.map((f) => cents(f.cents)));
    const total = add(
      add(subtract(cents(q.subtotalCents), cents(q.discountCents)), cents(q.feeCents)),
      cents(q.taxCents),
    );
    if (gross !== q.subtotalCents || fees !== q.feeCents || total !== q.totalCents)
      throw new JournalUnbalancedError(
        `Order ${orderId}: its saved prices do not add up (lines ${String(gross)} / subtotal ${String(q.subtotalCents)}, fees ${String(fees)} / ${String(q.feeCents)}, total ${String(q.totalCents)})`,
        orderId,
      );
    for (const l of q.lines) put(`SALES:${l.taxCategoryId}`, neg(cents(l.extendedCents)));
    for (const f of q.fees)
      put(f.kind === 'DELIVERY' ? 'DELIVERY_FEES' : 'SERVICE_FEES', neg(cents(f.cents)));
    put('DISCOUNTS', cents(q.discountCents));
    put('SALES_TAX', neg(cents(q.taxCents)));
    // Sales tax stays as charged: whether a refund lowers it is the bookkeeper's call (Q-21).
    const refunded = cents(s.refundedCents ?? 0);
    put('REFUNDS', refunded);
    owed = add(owed, subtract(cents(q.totalCents), refunded));
  }
  if (owed > 0) put('UNPAID_ORDERS', owed);
  if (owed < 0) put('CUSTOMER_CREDITS', owed);
  return out;
}

const ORDER: readonly JournalAccount[] = [
  'CASH',
  'CARD_CLEARING',
  'CARD_CLEARING_TEST',
  'CARD_TERMINAL',
  'CUSTOMER_CREDIT_REDEEMED',
  'UNPAID_ORDERS',
  'DISCOUNTS',
  'REFUNDS',
  'CASH_OVER_SHORT',
  'SALES',
  'DELIVERY_FEES',
  'SERVICE_FEES',
  'SALES_TAX',
  'TIPS_PAYABLE',
  'CUSTOMER_CREDITS',
  'OPENING_EQUITY',
];

const SOURCE_WORDS: Readonly<Record<MoneySource, string>> = {
  DRAWER_OPEN: 'drawer opening count',
  BANK_ISSUED: 'driver bank',
  CASH_CAPTURED: 'cash payment',
  CASH_HANDED_IN: 'driver hand-in',
  CARD_CAPTURED: 'card payment',
  CARD_TIP_EARNED: 'tip earned',
  CARD_TIP_PAID: 'tip payout',
  CASH_VARIANCE: 'count difference',
  REVERSAL: 'reversal',
  CARD_REFUNDED: 'card refund',
  COUNTER_CASH_RECORDED: 'counter cash payment',
  EXTERNAL_CARD_RECORDED: 'card terminal payment',
  TENDER_REVERSED: 'undone payment',
  TENDER_CORRECTED: 'tender correction',
  TENDER_REFUNDED: 'recorded refund',
  CUSTOMER_CREDIT_RECORDED: 'customer credit payment',
};

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? '' : 's'}`;
}

function memoFor(
  account: JournalAccount,
  net: Cents,
  orders: number,
  bySource: ReadonlyMap<MoneySource, ReadonlySet<string>> | undefined,
): string {
  const fromOrders = orders > 0 ? plural(orders, 'order') : '';
  const fromMoney =
    bySource === undefined
      ? ''
      : [...bySource]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([source, ids]) => plural(ids.size, SOURCE_WORDS[source]))
          .join(', ');
  const what = [fromOrders, fromMoney].filter((s) => s !== '').join('; ');
  switch (account) {
    case 'UNPAID_ORDERS':
      return `${net > 0 ? 'More owed' : 'Less owed'} on sent orders (${what})`;
    case 'CUSTOMER_CREDITS':
      return `Paid on cancelled or overpaid orders, refund or review (${what})`;
    case 'CUSTOMER_CREDIT_REDEEMED':
      return `Customer credit spent on orders, not money received (${what})`;
    case 'TIPS_PAYABLE':
      return `Card tips owed to staff (${what})`;
    default:
      return what;
  }
}
