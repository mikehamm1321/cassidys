import { describe, expect, it } from 'vitest';
import type { OperationsReport } from '@cassidys/contracts';
import { operationsCsvRows } from '../src/routes/report-csv';

describe('operations CSV tender labels', () => {
  it('labels every tender in words, customer credit as "Customer credit" after Online (ADR-0019)', () => {
    const tenders: OperationsReport['tenders'] = {
      rows: [
        { tender: 'CASH', count: 2, cents: 4000, shareBps: 2759 },
        { tender: 'CREDIT', count: 1, cents: 2500, shareBps: 1724 },
        { tender: 'ONLINE', count: 1, cents: 1000, shareBps: 690 },
        { tender: 'CUSTOMER_CREDIT', count: 6, cents: 6500, shareBps: 4483 },
        { tender: 'CARD_READER', count: 1, cents: 500, shareBps: 345 },
      ],
      cents: 14_500,
      tipCents: 0,
    };
    const rows = operationsCsvRows('tenders', { tenders } as OperationsReport);
    expect(rows).toEqual([
      ['Paid by', 'Payments', 'Amount', 'Share %'],
      ['Cash', 2, '40.00', '27.59'],
      ['Credit', 1, '25.00', '17.24'],
      ['Online', 1, '10.00', '6.90'],
      ['Customer credit', 6, '65.00', '44.83'],
      ['Card reader', 1, '5.00', '3.45'],
    ]);
  });
});
