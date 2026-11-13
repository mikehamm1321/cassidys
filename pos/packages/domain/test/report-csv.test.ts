import { describe, expect, it } from 'vitest';
import { csvDollars, csvPercent, toCsv } from '../src/reports/csv';

describe('report CSV (M9-T07)', () => {
  it('writes rows with CRLF and quotes only what needs quoting', () => {
    expect(
      toCsv([
        ['Item', 'Size', 'Quantity'],
        ['Buffalo Wings, 10 pc', 'Regular', 3],
        ['Say "cheese"', 'Large', 1],
        ['Two\nlines', '', 0],
      ]),
    ).toBe(
      'Item,Size,Quantity\r\n"Buffalo Wings, 10 pc",Regular,3\r\n"Say ""cheese""",Large,1\r\n"Two\nlines",,0\r\n',
    );
  });

  it('never lets a text cell start a spreadsheet formula', () => {
    expect(toCsv([['=HYPERLINK("x")', '+1', '@SUM', '-x', '\tcmd']])).toBe(
      `"'=HYPERLINK(""x"")",'+1,'@SUM,'-x,'\tcmd\r\n`,
    );
    // Numbers stay numbers, negatives included.
    expect(toCsv([[-5, csvDollars(-300)]])).toBe('-5,-3.00\r\n');
  });

  it('guards a text cell that starts with a minus and a number but is not one (wave 16)', () => {
    // "-1+1" or "-2*A1" would be worked out by a spreadsheet; only a plain number passes.
    expect(toCsv([['-1+1', '-2*A1', '-1-1', '-3.00x', '-1,5', '-.5+1', '-1e3']])).toBe(
      `'-1+1,'-2*A1,'-1-1,'-3.00x,"'-1,5",'-.5+1,'-1e3\r\n`,
    );
    expect(toCsv([['-3.00', '-12', '-0.5', '-.5', '-1.']])).toBe('-3.00,-12,-0.5,-.5,-1.\r\n');
  });

  it('writes money as plain dollars (no $, no thousands commas) from integer cents', () => {
    expect([0, 5, 99, 100, 10287, 123456789, -1].map(csvDollars)).toEqual([
      '0.00',
      '0.05',
      '0.99',
      '1.00',
      '102.87',
      '1234567.89',
      '-0.01',
    ]);
    expect(() => csvDollars(1.5)).toThrow();
  });

  it('writes basis points as a percent with two decimals', () => {
    expect([8811, 10000, 5, 0].map(csvPercent)).toEqual(['88.11', '100.00', '0.05', '0.00']);
  });
});
