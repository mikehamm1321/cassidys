import { describe, expect, it } from 'vitest';
import {
  SETTLEMENT_SOURCES,
  SYNTHETIC_BATCH_V1_COLUMNS,
  SettlementImportError,
  syntheticBatchV1,
} from '../src/reports/settlement-source';

const HEADER = SYNTHETIC_BATCH_V1_COLUMNS.join(',');
const DAY = '2026-11-05';
const file = (...rows: string[]) => [HEADER, ...rows].join('\n');
const refused = (text: string, day = DAY): SettlementImportError => {
  try {
    syntheticBatchV1.parse(text, day);
  } catch (error) {
    if (error instanceof SettlementImportError) return error;
    throw error;
  }
  throw new Error('The file was accepted');
};

describe('synthetic-batch-v1 import (M6-T13)', () => {
  it('reads two terminals exactly, cents from text and never through a float', () => {
    const batches = syntheticBatchV1.parse(
      file(
        `${DAY},T1,0412,11,269.12,1,8.99,7.07,2026-11-07,253.06,DEP-1107`,
        `${DAY},T2,,6,144.25,1,6.99,,,,`,
      ),
      DAY,
    );
    expect(batches).toEqual([
      {
        terminal: 'T1',
        batchRef: '0412',
        salesCount: 11,
        salesCents: 26_912,
        refundsCount: 1,
        refundsCents: 899,
        feesCents: 707,
        deposit: { date: '2026-11-07', amountCents: 25_306, reference: 'DEP-1107' },
      },
      {
        terminal: 'T2',
        batchRef: null,
        salesCount: 6,
        salesCents: 14_425,
        refundsCount: 1,
        refundsCents: 699,
        feesCents: null,
        deposit: null,
      },
    ]);
    // 0.29, 0.57 and 1.15 are the classic float traps (0.29 * 100 = 28.999...).
    const traps = syntheticBatchV1.parse(file(`${DAY},T1,,3,0.29,1,0.57,1.15,,,`), DAY);
    expect(traps[0]).toMatchObject({ salesCents: 29, refundsCents: 57, feesCents: 115 });
    expect(SETTLEMENT_SOURCES['synthetic-batch-v1']).toBe(syntheticBatchV1);
  });

  it('accepts a byte-order mark, Windows line ends and one final empty line', () => {
    const text = `\uFEFF${HEADER}\r\n${DAY},T1,,1,1.00,0,0.00,,,,\r\n`;
    expect(syntheticBatchV1.parse(text, DAY)).toHaveLength(1);
  });

  it.each([
    ['a 16-digit number in batch_ref', `${DAY},T1,4111111111111111,1,1.00,0,0.00,,,,`, 2],
    ['a spaced card number in terminal', `${DAY},4111 1111 1111 1111,,1,1.00,0,0.00,,,,`, 2],
    [
      'a dashed card number in deposit_ref',
      `${DAY},T1,,1,1.00,0,0.00,,2026-11-06,1.00,5500-0000-0000-0004`,
      2,
    ],
    ['a masked card number', `${DAY},T1,XXXXXXXXXXXX4242,1,1.00,0,0.00,,,,`, 2],
    ['an extra column holding a card number', `${DAY},T1,,1,1.00,0,0.00,,,,,378282246310005`, 2],
  ])('refuses %s with its line, never echoing it', (_name, row, line) => {
    const error = refused(file(`${DAY},T9,,1,1.00,0,0.00,,,,`, row));
    expect(error.line).toBe(line + 1);
    expect(error.message).toMatch(/card number/i);
    expect(error.message).not.toMatch(/\d{5,}/);
  });

  it('checks card numbers before anything else, even on a malformed line', () => {
    const error = refused(['nonsense', '4111111111111111'].join('\n'));
    expect(error.line).toBe(2);
    expect(error.message).toMatch(/card number/i);
  });

  it.each(['card_number', 'cardholder', 'name', 'pan', 'expiry', 'cvv', 'account'])(
    'refuses a %s column as card or cardholder data',
    (column) => {
      const error = refused(`${HEADER},${column}\n${DAY},T1,,1,1.00,0,0.00,,,,,x`);
      expect(error.line).toBe(1);
      expect(error.message).toMatch(/card or cardholder data/);
    },
  );

  it.each([
    ['missing column', HEADER.replace(',deposit_ref', ''), 1, /columns must be exactly/],
    ['unknown column', `${HEADER},note`, 1, /columns must be exactly/],
    [
      'reordered columns',
      HEADER.replace('sales_count,sales_amount', 'sales_amount,sales_count'),
      1,
      /columns must be exactly/,
    ],
  ])('refuses a header with a %s', (_name, header, line, message) => {
    const error = refused(`${header}\n${DAY},T1,,1,1.00,0,0.00,,,,`);
    expect(error.line).toBe(line);
    expect(error.message).toMatch(message);
  });

  it.each([
    ['no batch lines', '', /no batch lines/],
    ['too few fields', `${DAY},T1,,1,1.00,0,0.00,,,`, /Expected 11 fields, found 10/],
    ['a thousands comma', `${DAY},T1,,1,1,234.00,0,0.00,,,,`, /Expected 11 fields, found 12/],
    ['one decimal', `${DAY},T1,,1,1.5,0,0.00,,,,`, /sales_amount must be dollars/],
    ['no decimals', `${DAY},T1,,1,15,0,0.00,,,,`, /sales_amount must be dollars/],
    ['a dollar sign', `${DAY},T1,,1,$1.50,0,0.00,,,,`, /sales_amount must be dollars/],
    ['a negative amount', `${DAY},T1,,1,1.00,0,-1.00,,,,`, /refunds_amount must be dollars/],
    ['an exponent', `${DAY},T1,,1,1e3,0,0.00,,,,`, /sales_amount must be dollars/],
    ['a fractional count', `${DAY},T1,,1.0,1.00,0,0.00,,,,`, /sales_count must be a whole number/],
    ['a bad fee', `${DAY},T1,,1,1.00,0,0.00,abc,,,`, /fees_amount must be dollars/],
    ['another business date', `2026-11-06,T1,,1,1.00,0,0.00,,,,`, /must be 2026-11-05/],
    ['an impossible date', `2026-02-30,T1,,1,1.00,0,0.00,,,,`, /business_date must be a date/],
    ['half a deposit', `${DAY},T1,,1,1.00,0,0.00,,2026-11-06,1.00,`, /all be filled or all empty/],
    [
      'a deposit before the day',
      `${DAY},T1,,1,1.00,0,0.00,,2026-11-04,1.00,D1`,
      /cannot be before/,
    ],
    ['quotes', `${DAY},"T1",,1,1.00,0,0.00,,,,`, /Quotes are not allowed/],
    ['a sale total without a count', `${DAY},T1,,0,1.00,0,0.00,,,,`, /Sales need a count/],
    ['a bad terminal name', `${DAY},T1!,,1,1.00,0,0.00,,,,`, /terminal/],
  ])('refuses the whole file for %s, naming line 2', (_name, row, message) => {
    const error = refused(file(row).replace(/\n$/, ''));
    expect(error.line).toBe(2);
    expect(error.message).toMatch(message);
  });

  it('refuses an empty line in the middle with its own line number', () => {
    const error = refused(file(`${DAY},T1,,1,1.00,0,0.00,,,,`, '', `${DAY},T2,,1,1.00,0,0.00,,,,`));
    expect(error.line).toBe(3);
    expect(error.message).toMatch(/Empty line/);
  });

  it('refuses the same batch twice and more than 20 batches', () => {
    const twice = refused(
      file(`${DAY},T1,0412,1,1.00,0,0.00,,,,`, `${DAY},t1,0412,2,2.00,0,0.00,,,,`),
    );
    expect(twice.line).toBe(3);
    expect(twice.message).toMatch(/listed twice/);
    const many = Array.from({ length: 21 }, (_, i) => `${DAY},T${String(i)},,1,1.00,0,0.00,,,,`);
    expect(refused(file(...many)).line).toBe(22);
  });
});
