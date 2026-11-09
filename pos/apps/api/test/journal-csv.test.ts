import { describe, expect, it } from 'vitest';
import { toCsv } from '@cassidys/domain';
import { accountSafe, journalCsvRows } from '../src/routes/reports';

describe('sales journal CSV (M9-T10)', () => {
  it('writes QuickBooks journal rows: US dates, one side blank, safe account names', () => {
    const csv = toCsv(
      journalCsvRows({
        days: [
          {
            entry: {
              date: '2026-11-09',
              number: 'POS-20261109',
              lines: [
                { account: 'CASH', debitCents: 1234, creditCents: 0, memo: '1 cash payment' },
                {
                  account: 'SALES',
                  taxCategoryId: 'hot',
                  debitCents: 0,
                  creditCents: 1234,
                  memo: '1 order',
                },
              ],
            },
          },
        ],
        // A colon would make "Food" a parent account in QuickBooks; quotes are refused.
        taxCategoryNames: new Map([['hot', 'Food: "hot"']]),
      }),
    );
    expect(csv.split('\r\n')).toEqual([
      'Journal No.,Journal Date,Account Name,Debits,Credits,Description',
      'POS-20261109,11/09/2026,Cash on hand,12.34,,2026-11-09: 1 cash payment',
      "POS-20261109,11/09/2026,Sales - Food - 'hot',,12.34,2026-11-09: 1 order",
      '',
    ]);
  });

  it('keeps account names free of colons and double quotes', () => {
    expect(accountSafe('  Food:  Hot "deli" ')).toBe("Food - Hot 'deli'");
  });
});
