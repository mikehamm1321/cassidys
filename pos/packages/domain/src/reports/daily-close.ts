import {
  DailyCloseTotalsSchema,
  type DailyCloseTotals,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { cents, centsFromBigInt, divideRounded } from '../money/index';

/** Already priced snapshots selected by the hub's business-day/as-of query. */
export interface CloseSale {
  status: OrderSnapshot['fulfillmentStatus'];
  type: OrderSnapshot['fulfillment']['type'];
  grossCents: number;
  discountCents: number;
  taxCents: number;
  feeCents: number;
  totalCents: number;
}
export interface CloseReceipt {
  /**
   * customerCredit (ADR-0019): credit on a customer's file spent on an order. Its own line,
   * never in the shop's takings, money handed back, or counter or driver cash.
   */
  tender: 'cash' | 'credit' | 'online' | 'otherCard' | 'testCard' | 'customerCredit';
  /** Signed payment/reversal amount; tips are separate from the order balance. */
  amountCents: number;
  tipCents: number;
  /**
   * Money actually returned, positive; zero for a wrong-button undo. For customerCredit: the
   * credit put back on the customer's file as money given back (counted on its own line only).
   */
  returnedCents: number;
  driver: boolean;
}
export interface CloseCashMovement {
  source: string;
  deltaCents: number;
}
export interface EarlierOrderChange {
  before: CloseSale;
  after: CloseSale;
}
const sum = (values: readonly number[]) =>
  centsFromBigInt(values.reduce((s, v) => s + BigInt(cents(v)), 0n));

/** Pure aggregation only: never prices an order or treats a cash transfer as a sale. */
export function dailyCloseTotals(
  sales: readonly CloseSale[],
  receipts: readonly CloseReceipt[],
  movements: readonly CloseCashMovement[],
  earlierOrders: readonly EarlierOrderChange[] = [],
): DailyCloseTotals {
  const sold = sales.filter((s) => s.status !== 'DRAFT' && s.status !== 'CANCELLED');
  const voided = sales.filter((s) => s.status === 'CANCELLED');
  const grossCents = sum(sold.map((s) => s.grossCents));
  const discountCents = sum(sold.map((s) => s.discountCents));
  const netCents = sum([grossCents, 0 - discountCents]);
  const tenderTotals = (tender: CloseReceipt['tender']) => {
    const rows = receipts.filter((r) => r.tender === tender);
    const net = sum(rows.flatMap((r) => [r.amountCents, r.tipCents]));
    const refunded = sum(rows.map((r) => r.returnedCents));
    return {
      receivedCents: sum([net, refunded]),
      refundedCents: refunded,
      netCents: net,
      tipCents: sum(rows.map((r) => r.tipCents)),
    };
  };
  const tenders = {
    cash: tenderTotals('cash'),
    credit: tenderTotals('credit'),
    online: tenderTotals('online'),
    otherCard: tenderTotals('otherCard'),
    testCard: tenderTotals('testCard'),
    customerCredit: tenderTotals('customerCredit'),
  };
  // The shop's takings: money that came in. Never test cards, never customer credit.
  const shop = [tenders.cash, tenders.credit, tenders.online, tenders.otherCard];
  const byType = new Map<string, number>();
  for (const order of sold) byType.set(order.type, (byType.get(order.type) ?? 0) + 1);
  const moved = (source: string) =>
    sum(movements.filter((m) => m.source === source).map((m) => m.deltaCents));
  const value = (s: CloseSale) =>
    s.status === 'DRAFT' || s.status === 'CANCELLED'
      ? { netCents: 0, taxCents: 0, feeCents: 0, totalCents: 0 }
      : {
          netCents: sum([s.grossCents, -s.discountCents]),
          taxCents: s.taxCents,
          feeCents: s.feeCents,
          totalCents: s.totalCents,
        };
  const changes = earlierOrders
    .map(({ before, after }) => {
      const a = value(before),
        b = value(after);
      return {
        netCents: sum([b.netCents, 0 - a.netCents]),
        taxCents: sum([b.taxCents, -a.taxCents]),
        feeCents: sum([b.feeCents, -a.feeCents]),
        totalCents: sum([b.totalCents, -a.totalCents]),
        voidedOrders: before.status !== 'CANCELLED' && after.status === 'CANCELLED' ? 1 : 0,
        voidedCents:
          before.status !== 'CANCELLED' && after.status === 'CANCELLED' ? a.totalCents : 0,
      };
    })
    .filter((c) => Object.values(c).some((v) => v !== 0));
  return DailyCloseTotalsSchema.parse({
    sales: {
      orders: sold.length,
      grossCents,
      discountCents,
      netCents,
      taxCents: sum(sold.map((s) => s.taxCents)),
      feeCents: sum(sold.map((s) => s.feeCents)),
      totalCents: sum(sold.map((s) => s.totalCents)),
      averageCents:
        sold.length === 0
          ? 0
          : centsFromBigInt(divideRounded(BigInt(netCents), BigInt(sold.length))),
      voidedOrders: voided.length,
      voidedCents: sum(voided.map((s) => s.totalCents)),
      byType: [...byType]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([type, orders]) => ({ type, orders })),
    },
    tenders: {
      ...tenders,
      shopNetCents: sum(shop.map((t) => t.netCents)),
      shopRefundedCents: sum(shop.map((t) => t.refundedCents)),
      counterCashCents: sum(
        receipts.filter((r) => r.tender === 'cash' && !r.driver).map((r) => r.amountCents),
      ),
      driverCashCents: sum(
        receipts.filter((r) => r.tender === 'cash' && r.driver).map((r) => r.amountCents),
      ),
    },
    register: {
      movementCents: sum(movements.map((m) => m.deltaCents)),
      bankIssuedCents: 0 - moved('BANK_ISSUED'),
      handedInCents: moved('CASH_HANDED_IN'),
      cardTipsPaidCents: 0 - moved('CARD_TIP_PAID'),
    },
    earlierOrderChanges: {
      orders: changes.length,
      netCents: sum(changes.map((c) => c.netCents)),
      taxCents: sum(changes.map((c) => c.taxCents)),
      feeCents: sum(changes.map((c) => c.feeCents)),
      totalCents: sum(changes.map((c) => c.totalCents)),
      voidedOrders: changes.reduce((n, c) => n + c.voidedOrders, 0),
      voidedCents: sum(changes.map((c) => c.voidedCents)),
    },
  });
}
