import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  DeliveryReportQuerySchema,
  DeliveryReportSectionSchema,
  type DeliveryReport,
  type DeliveryReportSection,
} from '@cassidys/contracts';
import { DeliveryReportStore } from '@cassidys/database';
import { csvDollars, csvPercent, toCsv, type CsvCell } from '@cassidys/domain';
import { shopPosition } from '../customers/address-lookup';
import { ApiError, parseWith } from '../errors';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

const BAND: Record<string, string> = {
  UNDER_1: 'Under 1 mile',
  FROM_1_TO_2: '1 to 2 miles',
  FROM_2_TO_3: '2 to 3 miles',
  OVER_3: 'Over 3 miles',
};

/**
 * Wave 16 (w53): the delivery report for managers (REPORTS_VIEW), GET
 * /v1/reports/delivery?from&to as JSON, and its tables as CSV at
 * /v1/reports/delivery/<section>.csv?from&to. Read only: no audit row, no idempotency key.
 * Same range rules and errors as the sales report. Distances are measured from the shop's
 * own position as the map and address suggestions find it (`shopPosition`); without one the
 * report says so and shows no distances.
 */
export const reportDeliveryRoutes: FastifyPluginCallback = (app, _options, done) => {
  const load = async (query: unknown): Promise<DeliveryReport> => {
    const range = parseWith(DeliveryReportQuerySchema, query, 'query');
    const days = (Date.parse(range.to) - Date.parse(range.from)) / DAY_MS + 1;
    if (days < 1)
      throw ApiError.badRequest('REPORT_RANGE_INVALID', 'The start date is after the end date');
    if (days > MAX_DAYS)
      throw ApiError.badRequest(
        'REPORT_RANGE_INVALID',
        `A report covers at most ${String(MAX_DAYS)} days`,
      );
    if (app.reportDb === undefined)
      throw new ApiError(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database', {
        retryable: true,
      });
    return new DeliveryReportStore(app.reportDb).report(
      app.locationId,
      range,
      app.clock.now(),
      await shopPosition(app),
    );
  };

  app.get('/reports/delivery', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request.query),
  );

  const params = z.object({ file: z.string() });
  app.get(
    '/reports/delivery/:file',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request, reply) => {
      const { file } = parseWith(params, request.params, 'params');
      const section = DeliveryReportSectionSchema.safeParse(file.replace(/\.csv$/, ''));
      if (!file.endsWith('.csv') || !section.success) throw ApiError.notFound('Report');
      const report = await load(request.query);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="delivery-${section.data}-${report.from}-to-${report.to}.csv"`,
        )
        .send(toCsv(deliveryCsvRows(section.data, report)));
    },
  );
  done();
};

/** Whole seconds as minutes with one decimal ("26.0"), or blank when not measured. */
function minutes(seconds: number | null): string {
  return seconds === null ? '' : (Math.round(seconds / 6) / 10).toFixed(1);
}
const percent = (bps: number | null) => (bps === null ? '' : csvPercent(bps));
const GROUP_HEAD = ['Deliveries', 'Net', 'Measured', 'On time %', 'Door to door (min)'];
const group = (g: {
  deliveries: number;
  netCents: number;
  measured: number;
  onTimeBps: number | null;
  doorAverageSeconds: number | null;
}): CsvCell[] => [
  g.deliveries,
  csvDollars(g.netCents),
  g.measured,
  percent(g.onTimeBps),
  minutes(g.doorAverageSeconds),
];

/** One table of the delivery report as CSV rows, header first. Times in minutes. */
export function deliveryCsvRows(section: DeliveryReportSection, r: DeliveryReport): CsvCell[][] {
  switch (section) {
    case 'drivers':
      return [
        [
          'Driver',
          'Deliveries',
          'Trips',
          'Stops a trip',
          'On the road (min)',
          'Door to door (min)',
          'Measured',
          'On time %',
        ],
        ...r.drivers.map((d) => [
          d.name,
          d.deliveries,
          d.runs,
          (d.stopsPerRunHundredths / 100).toFixed(2),
          minutes(d.roadAverageSeconds),
          minutes(d.doorAverageSeconds),
          d.measured,
          percent(d.onTimeBps),
        ]),
      ];
    case 'zones':
      return [
        ['Zone', 'Fees', ...GROUP_HEAD],
        ...r.zones.map((z) => [z.name, csvDollars(z.feeCents), ...group(z)]),
      ];
    case 'distances':
      return [
        ['Distance', ...GROUP_HEAD],
        ...r.distances.rows.map((d) => [BAND[d.band] ?? d.band, ...group(d)]),
        ['No position stored', r.distances.noPosition, '', '', '', ''],
      ];
    case 'hours':
      return [
        ['Hour', ...GROUP_HEAD],
        ...r.hours.map((h) => [`${String(h.hour).padStart(2, '0')}:00`, ...group(h)]),
      ];
    case 'late':
      return [
        ['Order', 'Business date', 'Promised', 'Delivered', 'Minutes late'],
        ...r.late.map((l) => [
          l.displayNumber === null ? '' : `#${String(l.displayNumber)}`,
          l.businessDate,
          localTime(l.promisedAt, r.timeZone),
          localTime(l.deliveredAt, r.timeZone),
          l.minutesLate,
        ]),
      ];
  }
}

/** "2026-11-09 18:45" in the shop's time zone. */
function localTime(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const seconds = get('second') === '00' ? '' : `:${get('second')}`;
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}${seconds}`;
}
