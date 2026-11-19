import { describe, expect, it } from 'vitest';
import { MONEY_MESSAGES, dollars, parseMoney, type MoneyRules } from '../src/model/money';

/** w89: one parser for every amount typed in the back office (expected values by hand). */
describe('parseMoney', () => {
  const accepted: [string, number][] = [
    ['12', 1200],
    ['12.5', 1250],
    ['12.50', 1250],
    ['$12.50', 1250],
    ['1,204.50', 120_450],
    ['  12.50  ', 1250],
    [' $1,204.50 ', 120_450],
    ['.5', 50],
    ['0', 0],
    ['0.29', 29], // 0.29 * 100 is 28.999… in floating point
    ['1,000', 100_000],
    ['1250', 125_000], // read as typed; the Changes tab asks for a second look instead
  ];
  it.each(accepted)('reads %j as %i cents', (text, cents) => {
    expect(parseMoney(text)).toEqual({ ok: true, cents });
  });

  const refused: [string, string][] = [
    ['1,2O4.50', MONEY_MESSAGES.format], // a letter O for a zero
    ['5.', MONEY_MESSAGES.format],
    ['1.005', MONEY_MESSAGES.decimals],
    ['12.505', MONEY_MESSAGES.decimals],
    ['００１', MONEY_MESSAGES.format], // full-width digits
    ['1e3', MONEY_MESSAGES.format],
    ['abc', MONEY_MESSAGES.format],
    ['12.5O', MONEY_MESSAGES.format],
    ['1,20,4', MONEY_MESSAGES.format],
    ['$-2', MONEY_MESSAGES.format],
    ['NaN', MONEY_MESSAGES.format],
    ['Infinity', MONEY_MESSAGES.format],
    ['-2', MONEY_MESSAGES.negative],
    ['-0', MONEY_MESSAGES.negative],
    ['-$2.00', MONEY_MESSAGES.negative],
    ['', MONEY_MESSAGES.empty],
    ['   ', MONEY_MESSAGES.empty],
  ];
  it.each(refused)('refuses %j: %s', (text, reason) => {
    expect(parseMoney(text)).toEqual({ ok: false, reason });
  });

  it('takes an empty optional amount as no amount, and an empty required one as an error', () => {
    expect(parseMoney('', { required: false })).toEqual({ ok: true, cents: undefined });
    expect(parseMoney('  ', { required: false })).toEqual({ ok: true, cents: undefined });
    expect(parseMoney('')).toEqual({ ok: false, reason: 'Enter an amount, like 12.50' });
    // Optional does not mean anything goes.
    expect(parseMoney('1,2O4.50', { required: false }).ok).toBe(false);
  });

  it('takes a minus only where the field allows one', () => {
    const signed: MoneyRules = { allowNegative: true };
    expect(parseMoney('-2', signed)).toEqual({ ok: true, cents: -200 });
    expect(parseMoney('-$2.05', signed)).toEqual({ ok: true, cents: -205 });
    expect(parseMoney('-2.005', signed)).toEqual({ ok: false, reason: MONEY_MESSAGES.decimals });
  });

  it("refuses anything over the field's most, saying what the most is", () => {
    const hourly: MoneyRules = { maxCents: 100_000 };
    expect(parseMoney('1000', hourly)).toEqual({ ok: true, cents: 100_000 });
    expect(parseMoney('1,000.00', hourly)).toEqual({ ok: true, cents: 100_000 });
    expect(parseMoney('1000.01', hourly)).toEqual({
      ok: false,
      reason: 'Must be at most $1,000.00',
    });
    expect(parseMoney('-1000.01', { ...hourly, allowNegative: true }).ok).toBe(false);
  });

  it('refuses amounts beyond what cents can hold exactly', () => {
    expect(parseMoney('90071992547409.92').ok).toBe(false);
  });

  // Audit 2026-11-19 item 4: pins what works today (expected values by hand).
  it.each<[string, ReturnType<typeof parseMoney>]>([
    ['12.345', { ok: false, reason: MONEY_MESSAGES.decimals }],
    ['1e2', { ok: false, reason: MONEY_MESSAGES.format }],
    ['1,2,3', { ok: false, reason: MONEY_MESSAGES.format }],
    ['-1', { ok: false, reason: MONEY_MESSAGES.negative }],
    ['-0', { ok: false, reason: MONEY_MESSAGES.negative }],
    ['.99', { ok: true, cents: 99 }],
    ['', { ok: false, reason: MONEY_MESSAGES.empty }],
  ])('audit regression: %j', (text, expected) => {
    expect(parseMoney(text)).toEqual(expected);
  });

  it('shows amounts the one way: formatCents', () => {
    expect(dollars(120_450)).toBe('$1,204.50');
    expect(dollars(5)).toBe('$0.05');
    expect(dollars(-500)).toBe('-$5.00');
  });
});
