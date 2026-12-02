import {
  DeleteUsageActualsResponseSchema,
  MILLI_OUNCES_PER_POUND,
  USAGE_ACTUAL_MAX_MILLI_OUNCES,
  USAGE_COST_MAX_CENTS_PER_LB,
  UsageActualsResponseSchema,
  UsageReportSchema,
  splitCsvLine,
  type SaveUsageActualsRequest,
  type UsageActualRow,
  type UsageActuals,
  type UsageReport,
} from '@cassidys/contracts';
import { parseMoney } from '../model/money';
import { request } from './menu-admin';

/**
 * ADR-0020: ingredient usage and variance beside ProfitPlus (apps/api routes/report-usage.ts).
 * Every figure is the hub's. The only work done here is reading a ProfitPlus file (or typed
 * rows) into the rows the hub stores: names matched exactly, amounts read digit by digit.
 */

const range = (from: string, to: string) => new URLSearchParams({ from, to }).toString();

/** GET /v1/reports/usage (REPORTS_VIEW), at most 366 days. */
export async function getUsageReport(from: string, to: string): Promise<UsageReport> {
  return UsageReportSchema.parse(
    await request<unknown>('GET', `/v1/reports/usage?${range(from, to)}`),
  );
}

/** PUT /v1/reports/usage/actuals: replaces the period's rows. One key per Save press. */
export async function saveUsageActuals(
  from: string,
  to: string,
  body: SaveUsageActualsRequest,
  idempotencyKey: string,
): Promise<UsageActuals | null> {
  return UsageActualsResponseSchema.parse(
    await request<unknown>('PUT', `/v1/reports/usage/actuals?${range(from, to)}`, {
      headers: { 'idempotency-key': idempotencyKey },
      body: JSON.stringify(body),
    }),
  ).actuals;
}

/** DELETE /v1/reports/usage/actuals: how many rows were removed. */
export async function deleteUsageActuals(from: string, to: string): Promise<number> {
  return DeleteUsageActualsResponseSchema.parse(
    await request<unknown>('DELETE', `/v1/reports/usage/actuals?${range(from, to)}`),
  ).deleted;
}

/** One of the report's CSV files, as the hub names and formats it. */
export async function getUsageCsv(
  file: 'usage' | 'variance',
  from: string,
  to: string,
): Promise<string> {
  const body = await request<unknown>('GET', `/v1/reports/usage/${file}.csv?${range(from, to)}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}

export function newUsageSaveKey(): string {
  if (typeof crypto.randomUUID === 'function') return `usage-${crypto.randomUUID()}`;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `usage-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

// ---- Reading ProfitPlus's rows ---------------------------------------------------------------

/**
 * The import's columns until a real ProfitPlus export is seen (Q-13, Q-127): the first row
 * names them, in any order, capitals ignored. `cost_per_unit` may be left out or blank.
 */
export const USAGE_CSV_COLUMNS = [
  'ingredient',
  'actual_quantity',
  'unit',
  'cost_per_unit',
] as const;

export type UsageUnit = 'oz' | 'lb';

/** A row ready to save, with where it came from. */
export interface UsageMatchedRow extends UsageActualRow {
  /** The file line (CSV) or the row number (typed). */
  line: number;
  /** What the row said, as typed. */
  text: string;
}
/** A row that will not be saved, and why. Never guessed. */
export interface UsageProblemRow {
  line: number;
  text: string;
  reason: string;
}
export interface UsageImport {
  matched: UsageMatchedRow[];
  problems: UsageProblemRow[];
}

/** The ingredients an import can be matched to (the report's `known`). */
export type KnownIngredient = UsageReport['known'][number];

/**
 * "12.5" oz or lb as thousandths of an ounce, digit by digit (never through floating point).
 * Thousands commas are allowed ("1,204.5"). Finer than a thousandth of an ounce is rounded
 * half up (a pound has 16,000). Undefined when it is not a plain amount.
 */
export function quantityToMilli(text: string, unit: UsageUnit): number | undefined {
  const trimmed = text.trim();
  const plain = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed) ? trimmed.replaceAll(',', '') : trimmed;
  const m = /^(\d{1,12})(?:\.(\d{1,9}))?$/.exec(plain) ?? /^()\.(\d{1,9})$/.exec(plain);
  if (m === null) return undefined;
  const whole = m[1] === '' || m[1] === undefined ? '0' : m[1];
  const fraction = m[2] ?? '';
  const scaled =
    BigInt(`${whole}${fraction}`) * BigInt(unit === 'lb' ? MILLI_OUNCES_PER_POUND : 1000);
  const divisor = 10n ** BigInt(fraction.length);
  const q = scaled / divisor;
  const milli = (scaled - q * divisor) * 2n >= divisor ? q + 1n : q;
  return milli > BigInt(USAGE_ACTUAL_MAX_MILLI_OUNCES) ? undefined : Number(milli);
}

/** "oz", "lb" (capitals and spaces ignored), else undefined. */
export function readUnit(text: string): UsageUnit | undefined {
  const u = text.trim().toLowerCase();
  return u === 'oz' || u === 'lb' ? u : undefined;
}

/**
 * The ingredient a name stands for: an ingredient key, else exactly one ingredient's name,
 * capitals and surrounding spaces ignored. Never a near match.
 */
export function matchIngredient(
  text: string,
  known: readonly KnownIngredient[],
): { ok: true; ingredient: KnownIngredient } | { ok: false; reason: string } {
  const wanted = text.trim().toLowerCase();
  if (wanted === '') return { ok: false, reason: 'No ingredient name' };
  const byKey = known.filter((k) => k.ingredientKey.toLowerCase() === wanted);
  const byName =
    byKey.length > 0 ? byKey : known.filter((k) => k.name.trim().toLowerCase() === wanted);
  const [only, ...more] = byName;
  if (only === undefined)
    return { ok: false, reason: 'No ingredient in the recipes has this name' };
  if (more.length > 0)
    return {
      ok: false,
      reason: `More than one ingredient has this name (${byName.map((k) => k.ingredientKey).join(', ')}): use its code`,
    };
  return { ok: true, ingredient: only };
}

/** One row as read from the file or typed: matched, or the reason it will not be saved. */
export function readUsageRow(
  cells: { ingredient: string; quantity: string; unit: string; cost: string },
  known: readonly KnownIngredient[],
): { ok: true; row: UsageActualRow } | { ok: false; reason: string } {
  const match = matchIngredient(cells.ingredient, known);
  if (!match.ok) return match;
  const unit = readUnit(cells.unit);
  if (unit === undefined)
    return { ok: false, reason: `Unit "${cells.unit.trim()}" is not oz or lb` };
  const milli = quantityToMilli(cells.quantity, unit);
  if (milli === undefined)
    return { ok: false, reason: `Quantity "${cells.quantity.trim()}" is not an amount like 12.5` };
  const cost = parseMoney(cells.cost, { required: false });
  if (!cost.ok) return { ok: false, reason: `Cost "${cells.cost.trim()}": ${cost.reason}` };
  const perLb = cost.cents === undefined ? null : unit === 'lb' ? cost.cents : cost.cents * 16;
  if (perLb !== null && perLb > USAGE_COST_MAX_CENTS_PER_LB)
    return { ok: false, reason: 'The cost is more than $100,000.00 a pound' };
  return {
    ok: true,
    row: {
      ingredientKey: match.ingredient.ingredientKey,
      ingredientName: cells.ingredient.trim(),
      actualMilliOunces: milli,
      costCentsPerLb: perLb,
    },
  };
}

/** Rows into matched and problems; a second row for the same ingredient is a problem. */
function sortRows(
  read: { line: number; text: string; result: ReturnType<typeof readUsageRow> }[],
): UsageImport {
  const matched: UsageMatchedRow[] = [];
  const problems: UsageProblemRow[] = [];
  const seen = new Map<string, number>();
  for (const { line, text, result } of read) {
    if (!result.ok) {
      problems.push({ line, text, reason: result.reason });
      continue;
    }
    const first = seen.get(result.row.ingredientKey);
    if (first !== undefined) {
      problems.push({ line, text, reason: `The same ingredient as line ${String(first)}` });
      continue;
    }
    seen.set(result.row.ingredientKey, line);
    matched.push({ ...result.row, line, text });
  }
  return { matched, problems };
}

/**
 * A ProfitPlus usage file: the first row names the columns (`USAGE_CSV_COLUMNS`), each row
 * after it is one ingredient. Blank rows are skipped. A file without the columns gives one
 * problem and no rows.
 */
export function parseUsageCsv(text: string, known: readonly KnownIngredient[]): UsageImport {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r\n|\n|\r/);
  const headerAt = lines.findIndex((l) => l.trim() !== '');
  if (headerAt === -1)
    return { matched: [], problems: [{ line: 1, text: '', reason: 'The file is empty' }] };
  const header = splitCsvLine(lines[headerAt] ?? '').map((h) => h.trim().toLowerCase());
  const col = (name: string) => header.indexOf(name);
  const need = ['ingredient', 'actual_quantity', 'unit'].filter((c) => col(c) === -1);
  if (need.length > 0)
    return {
      matched: [],
      problems: [
        {
          line: headerAt + 1,
          text: lines[headerAt] ?? '',
          reason: `The first row must name the columns ${USAGE_CSV_COLUMNS.join(', ')} (missing: ${need.join(', ')})`,
        },
      ],
    };
  const cell = (cells: string[], name: string) =>
    col(name) === -1 ? '' : (cells[col(name)] ?? '');
  const read = lines.flatMap((raw, index) => {
    if (index <= headerAt || raw.trim() === '') return [];
    const cells = splitCsvLine(raw);
    if (cells.every((c) => c.trim() === '')) return [];
    const ingredient = cell(cells, 'ingredient');
    return [
      {
        line: index + 1,
        text: ingredient.trim() === '' ? raw : ingredient.trim(),
        result: readUsageRow(
          {
            ingredient,
            quantity: cell(cells, 'actual_quantity'),
            unit: cell(cells, 'unit'),
            cost: cell(cells, 'cost_per_unit'),
          },
          known,
        ),
      },
    ];
  });
  return sortRows(read);
}

/** Rows typed on the screen (the ingredient picked by its code), read as a file's are. */
export interface TypedUsageRow {
  ingredient: string;
  quantity: string;
  unit: UsageUnit;
  cost: string;
}
export function readTypedRows(
  rows: readonly TypedUsageRow[],
  known: readonly KnownIngredient[],
): UsageImport {
  const nameOf = new Map(known.map((k) => [k.ingredientKey, k.name]));
  return sortRows(
    rows.flatMap((r, index) => {
      if (r.ingredient.trim() === '' && r.quantity.trim() === '' && r.cost.trim() === '') return [];
      const result = readUsageRow(r, known);
      const text = nameOf.get(r.ingredient) ?? r.ingredient.trim();
      // Typed rows are stored under the POS's own name for the ingredient.
      return [
        {
          line: index + 1,
          text,
          result: result.ok
            ? { ok: true as const, row: { ...result.row, ingredientName: text } }
            : result,
        },
      ];
    }),
  );
}
