import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  SalesReportQuerySchema,
  SalesReportSectionSchema,
  DailyCloseQuerySchema,
  TenderCorrectionListQuerySchema,
  type SalesReport,
  type SalesReportQuery,
  type SalesReportSection,
} from '@cassidys/contracts';
import {
  JournalDayOpenError,
  DailyCloseError,
  BusinessDayStore,
  TenderCorrectionListStore,
  JournalExportStore,
  ProfitPlusExportStore,
  SalesReportStore,
  type Db,
  type JournalExport,
} from '@cassidys/database';
import {
  csvDollars,
  csvPercent,
  DEFAULT_JOURNAL_ACCOUNTS,
  JournalUnbalancedError,
  quantityText,
  toCsv,
  type CsvCell,
  type ProfitPlusRow,
} from '@cassidys/domain';
import { ApiError, parseWith } from '../errors';

/** The longest range one report covers (a year, leap day included). */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * M9-T07 sales reports for managers (REPORTS_VIEW): GET /v1/reports/sales?from&to as JSON,
 * and each section as CSV at /v1/reports/sales/<section>.csv?from&to.
 */
export const reportRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.get(
    '/reports/daily-close/tenders',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request) => {
      const query = parseWith(TenderCorrectionListQuerySchema, request.query, 'query');
      if (!app.db) throw ApiError.unavailable('Payment records need the hub database');
      try {
        return await new TenderCorrectionListStore(app.db).list(
          app.locationId,
          query,
          app.clock.now(),
        );
      } catch (error) {
        if (error instanceof DailyCloseError)
          throw new ApiError(
            error.kind === 'FUTURE_DAY' ? 400 : 404,
            `DAILY_CLOSE_${error.kind}`,
            error.message,
          );
        throw error;
      }
    },
  );
  app.get(
    '/reports/daily-close',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request) => {
      const query = parseWith(DailyCloseQuerySchema, request.query, 'query');
      if (!app.db) throw ApiError.unavailable('Daily close needs the hub database');
      try {
        return (
          await new BusinessDayStore(app.db, app.clock, app.idGen).review(
            app.locationId,
            query.date,
          )
        ).report;
      } catch (error) {
        if (error instanceof DailyCloseError)
          throw new ApiError(
            error.kind === 'FUTURE_DAY' ? 400 : 404,
            `DAILY_CLOSE_${error.kind}`,
            error.message,
          );
        throw error;
      }
    },
  );
  const rangeOf = (query: unknown): { db: Db; range: SalesReportQuery } => {
    const range = parseWith(SalesReportQuerySchema, query, 'query');
    const days = (Date.parse(range.to) - Date.parse(range.from)) / DAY_MS + 1;
    if (days < 1)
      throw ApiError.badRequest('REPORT_RANGE_INVALID', 'The start date is after the end date');
    if (days > MAX_DAYS)
      throw ApiError.badRequest(
        'REPORT_RANGE_INVALID',
        `A report covers at most ${String(MAX_DAYS)} days`,
      );
    // C4: reports read through their own small pool, so a long one never holds a connection
    // the counter needs (the daily close above stays on the hub's own).
    if (app.reportDb === undefined)
      throw new ApiError(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database', {
        retryable: true,
      });
    return { db: app.reportDb, range };
  };
  const load = async (query: unknown): Promise<SalesReport> => {
    const { db, range } = rangeOf(query);
    return new SalesReportStore(db).report(app.locationId, range, app.clock.now());
  };

  app.get('/reports/sales', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request.query),
  );

  // M9-T10 (Q-21): the daily sales journal for the bookkeeper (QuickBooks Online layout).
  app.get(
    '/reports/journal.csv',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request, reply) => {
      const { db, range } = rangeOf(request.query);
      let journal: JournalExport;
      try {
        journal = await new JournalExportStore(db).export(app.locationId, range, app.clock.now());
      } catch (error) {
        if (error instanceof JournalDayOpenError)
          throw new ApiError(
            409,
            'JOURNAL_DAY_NOT_FINISHED',
            `The journal covers finished business days only, and ${error.date} has not finished yet (a day is ready 15 minutes after its cutoff). Choose dates up to yesterday.`,
            { details: { date: error.date, endsAt: error.endsAt.toISOString() }, retryable: true },
          );
        if (error instanceof JournalUnbalancedError)
          throw new ApiError(409, 'JOURNAL_UNBALANCED', error.message, {
            details: { orderId: error.orderId ?? null },
          });
        throw error;
      }
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="sales-journal-${range.from}-to-${range.to}.csv"`,
        )
        .send(toCsv(journalCsvRows(journal)));
    },
  );

  // M9-T06 (Q-13): what sold, for ProfitPlus to work out usage from its recipes.
  app.get(
    '/reports/profitplus.csv',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request, reply) => {
      const { db, range } = rangeOf(request.query);
      const rows = await new ProfitPlusExportStore(db).rows(app.locationId, range);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="profitplus-sales-${range.from}-to-${range.to}.csv"`,
        )
        .send(toCsv(profitPlusCsvRows(rows)));
    },
  );

  const params = z.object({ file: z.string() });
  app.get(
    '/reports/sales/:file',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request, reply) => {
      const { file } = parseWith(params, request.params, 'params');
      const section = SalesReportSectionSchema.safeParse(file.replace(/\.csv$/, ''));
      if (!file.endsWith('.csv') || !section.success) throw ApiError.notFound('Report');
      const report = await load(request.query);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="${section.data}-${report.from}-to-${report.to}.csv"`,
        )
        .send(toCsv(csvRows(section.data, report)));
    },
  );
  done();
};

/**
 * The daily journal as CSV rows in QuickBooks Online's journal import layout (US dates),
 * header first; account names are the defaults until the bookkeeper names theirs (Q-21).
 */
export function journalCsvRows({ days, taxCategoryNames }: JournalExport): CsvCell[][] {
  const rows: CsvCell[][] = [
    ['Journal No.', 'Journal Date', 'Account Name', 'Debits', 'Credits', 'Description'],
  ];
  for (const { entry } of days) {
    const [y, m, d] = entry.date.split('-');
    const date = `${m ?? ''}/${d ?? ''}/${y ?? ''}`;
    for (const line of entry.lines) {
      const base = DEFAULT_JOURNAL_ACCOUNTS[line.account];
      const account =
        line.taxCategoryId === undefined
          ? base
          : `${base} - ${accountSafe(taxCategoryNames.get(line.taxCategoryId) ?? line.taxCategoryId)}`;
      rows.push([
        entry.number,
        date,
        account,
        line.debitCents === 0 ? '' : csvDollars(line.debitCents),
        line.creditCents === 0 ? '' : csvDollars(line.creditCents),
        `${entry.date}: ${line.memo}`,
      ]);
    }
  }
  return rows;
}

/**
 * A name usable inside a QuickBooks account name: a colon would make it a sub-account and a
 * double quote is refused, so both become plain characters.
 */
export function accountSafe(name: string): string {
  return name.replaceAll(':', ' -').replaceAll('"', "'").replace(/\s+/g, ' ').trim();
}

/** The ProfitPlus export as CSV rows, header first (docs/specifications/PROFITPLUS_EXPORT.md). */
export function profitPlusCsvRows(rows: readonly ProfitPlusRow[]): CsvCell[][] {
  return [
    [
      'Date',
      'Sold or waste',
      'Type',
      'Code',
      'Name',
      'Size code',
      'Size',
      'Action',
      'Quantity',
      'Net sales',
    ],
    ...rows.map((r) => [
      r.date,
      r.outcome,
      r.type,
      r.code,
      r.name,
      r.sizeCode,
      r.size,
      r.action,
      quantityText(r.twelfths),
      r.netCents === null ? '' : csvDollars(r.netCents),
    ]),
  ];
}

/** One section as CSV rows, header first. */
export function csvRows(section: SalesReportSection, r: SalesReport): CsvCell[][] {
  switch (section) {
    case 'product-mix':
      return [
        ['Item', 'Size', 'Quantity', 'Gross', 'Discounts', 'Net', 'Share %'],
        ...r.productMix.map((p) => [
          p.itemName,
          p.variantName,
          p.quantity,
          csvDollars(p.grossCents),
          csvDollars(p.discountCents),
          csvDollars(p.netCents),
          csvPercent(p.shareBps),
        ]),
      ];
    case 'discounts':
      return [
        ['Kind', 'Label', 'Uses', 'Orders', 'Amount'],
        ...r.discounts.map((d) => [d.kind, d.label, d.uses, d.orders, csvDollars(d.cents)]),
      ];
    case 'hourly':
      return [
        ['Hour', 'Orders', 'Net'],
        ...r.hourly.map((h) => [
          `${String(h.hour).padStart(2, '0')}:00`,
          h.orders,
          csvDollars(h.netCents),
        ]),
      ];
    case 'channels':
      return [
        ['Channel', 'Order type', 'Orders', 'Net', 'Average ticket'],
        ...r.channels.map((c) => [
          c.channel,
          c.fulfillmentType,
          c.orders,
          csvDollars(c.netCents),
          csvDollars(c.averageCents),
        ]),
      ];
  }
}
