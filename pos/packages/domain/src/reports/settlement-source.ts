import {
  CARD_DATA_MESSAGE,
  looksLikeCardNumber,
  SettlementBatchListSchema,
  SettlementBatchSchema,
  type SettlementBatch,
  type SettlementFormat,
} from '@cassidys/contracts';
import { parseDecimalToCents } from '../money/index';

/**
 * M6-T13 import boundary. The real Echelon batch or deposit file format is unknown (Q-57), so
 * nothing here guesses it. Each format is one `SettlementSource`; the only one today is
 * our own plainly named synthetic format. A real one is added beside it once the owner sends a
 * sample, without touching the reconciliation.
 */
export interface SettlementSource {
  readonly format: SettlementFormat;
  /** Turn a file for ONE business day into batches, or throw SettlementImportError. */
  parse(text: string, businessDate: string): SettlementBatch[];
}

/** The whole file is refused; `line` is the 1-based line of the file (the header is line 1). */
export class SettlementImportError extends Error {
  constructor(
    readonly line: number,
    readonly reason: string,
  ) {
    super(`Line ${String(line)}: ${reason}`);
  }
}

/**
 * `synthetic-batch-v1`: OUR OWN test format, not Echelon's. One header line, then one line per
 * terminal batch, comma separated, no quotes, UTF-8 (a leading byte-order mark is allowed),
 * at most 20 batch lines, all for the same business day:
 *
 *   business_date   YYYY-MM-DD, must be the day being entered
 *   terminal        terminal name, letters/digits/space . _ # / -, up to 40 characters
 *   batch_ref       batch number as printed, same characters, or empty
 *   sales_count     whole number, up to 6 digits
 *   sales_amount    dollars with exactly two decimals, no sign or $ or commas: 1234.56
 *   refunds_count   whole number, up to 6 digits
 *   refunds_amount  dollars, as sales_amount
 *   fees_amount     dollars, or empty when the fees are not known (never assumed)
 *   deposit_date    YYYY-MM-DD or empty
 *   deposit_amount  dollars or empty
 *   deposit_ref     bank reference or empty; the three deposit columns are all filled or all empty
 *
 * Anything else refuses the whole file with the line number: an unknown or missing column, a
 * wrong count of fields, a bad number, and any field that looks like a card number. The
 * refusal never repeats the offending value.
 */
export const SYNTHETIC_BATCH_V1_COLUMNS = [
  'business_date',
  'terminal',
  'batch_ref',
  'sales_count',
  'sales_amount',
  'refunds_count',
  'refunds_amount',
  'fees_amount',
  'deposit_date',
  'deposit_amount',
  'deposit_ref',
] as const;

const CARD_COLUMN = /card|pan\b|holder|name|expir|cvv|cvc|track|account|number/i;
const AMOUNT = /^\d{1,9}\.\d{2}$/;
const COUNT = /^\d{1,6}$/;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MAX_ROWS = 20;

function validDate(text: string): boolean {
  if (!DATE.test(text)) return false;
  const d = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
}

function parseSynthetic(text: string, businessDate: string): SettlementBatch[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  // Card data first, over every line, before any other rule could stop earlier.
  lines.forEach((line, i) => {
    if (looksLikeCardNumber(line) || line.split(',').some((f) => looksLikeCardNumber(f)))
      throw new SettlementImportError(i + 1, CARD_DATA_MESSAGE);
  });
  const header = (lines[0] ?? '').split(',').map((c) => c.trim().toLowerCase());
  const cardColumn = header.find((c) => CARD_COLUMN.test(c));
  if (cardColumn !== undefined)
    throw new SettlementImportError(
      1,
      `Column "${cardColumn}" would hold card or cardholder data. This file cannot be imported.`,
    );
  if (header.join(',') !== SYNTHETIC_BATCH_V1_COLUMNS.join(','))
    throw new SettlementImportError(
      1,
      `The columns must be exactly: ${SYNTHETIC_BATCH_V1_COLUMNS.join(',')}`,
    );
  const rows = lines.slice(1);
  if (rows.length === 0) throw new SettlementImportError(2, 'The file has no batch lines');
  if (rows.length > MAX_ROWS)
    throw new SettlementImportError(MAX_ROWS + 2, `At most ${String(MAX_ROWS)} batch lines`);
  const batches = rows.map((row, i) => {
    const line = i + 2;
    const fail = (reason: string): never => {
      throw new SettlementImportError(line, reason);
    };
    if (row.trim() === '') fail('Empty line');
    if (row.includes('"')) fail('Quotes are not allowed');
    const fields = row.split(',').map((f) => f.trim());
    if (fields.length !== SYNTHETIC_BATCH_V1_COLUMNS.length)
      fail(
        `Expected ${String(SYNTHETIC_BATCH_V1_COLUMNS.length)} fields, found ${String(fields.length)}`,
      );
    const [date, terminal, batchRef, sc, sa, rc, ra, fees, dDate, dAmount, dRef] = fields as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    if (!validDate(date)) fail('business_date must be a date like 2026-11-07');
    if (date !== businessDate) fail(`business_date must be ${businessDate}, the day being entered`);
    const count = (value: string, column: string) =>
      COUNT.test(value) ? Number(value) : fail(`${column} must be a whole number`);
    // Exact string-to-cents: never through a float.
    const amount = (value: string, column: string) =>
      AMOUNT.test(value)
        ? parseDecimalToCents(value)
        : fail(`${column} must be dollars with two decimals, like 1234.56`);
    const depositParts = [dDate, dAmount, dRef].filter((v) => v !== '').length;
    if (depositParts !== 0 && depositParts !== 3)
      fail('deposit_date, deposit_amount and deposit_ref must all be filled or all empty');
    if (depositParts === 3 && !validDate(dDate))
      fail('deposit_date must be a date like 2026-11-09');
    if (depositParts === 3 && dDate < businessDate)
      fail('deposit_date cannot be before business_date');
    const candidate = {
      terminal,
      batchRef: batchRef === '' ? null : batchRef,
      salesCount: count(sc, 'sales_count'),
      salesCents: amount(sa, 'sales_amount'),
      refundsCount: count(rc, 'refunds_count'),
      refundsCents: amount(ra, 'refunds_amount'),
      feesCents: fees === '' ? null : amount(fees, 'fees_amount'),
      deposit:
        depositParts === 3
          ? { date: dDate, amountCents: amount(dAmount, 'deposit_amount'), reference: dRef }
          : null,
    };
    const parsed = SettlementBatchSchema.safeParse(candidate);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return fail(`${issue?.path.join('.') ?? 'line'}: ${issue?.message ?? 'not valid'}`);
    }
    return parsed.data;
  });
  const list = SettlementBatchListSchema.safeParse(batches);
  if (!list.success) {
    const issue = list.error.issues[0];
    const index = typeof issue?.path[0] === 'number' ? issue.path[0] : 0;
    throw new SettlementImportError(index + 2, issue?.message ?? 'Not valid');
  }
  return list.data;
}

export const syntheticBatchV1: SettlementSource = {
  format: 'synthetic-batch-v1',
  parse: parseSynthetic,
};

export const SETTLEMENT_SOURCES: Readonly<Record<SettlementFormat, SettlementSource>> = {
  'synthetic-batch-v1': syntheticBatchV1,
};
