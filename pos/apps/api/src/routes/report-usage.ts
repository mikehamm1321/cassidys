import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  SaveUsageActualsRequestSchema,
  UsageReportQuerySchema,
  UsageReportSectionSchema,
  type DeleteUsageActualsResponse,
  type UsageActualsResponse,
  type UsageReport,
} from '@cassidys/contracts';
import { UsageActualsError, UsageReportStore } from '@cassidys/database';
import { csvDollars, csvPercent, toCsv, type CsvCell } from '@cassidys/domain';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * ADR-0020 (Q-127): ingredient usage and variance beside ProfitPlus. Spec:
 * docs/specifications/USAGE_VARIANCE.md.
 *
 * - GET /v1/reports/usage?from&to (REPORTS_VIEW): theoretical usage from the current recipe
 *   weights, the coverage list, and the variance when ProfitPlus rows were brought in for
 *   exactly those dates. Read only, in one repeatable-read snapshot; no audit row.
 * - GET /v1/reports/usage/{usage,variance}.csv?from&to (REPORTS_VIEW).
 * - GET /v1/reports/usage/actuals?from&to (REPORTS_VIEW): the rows stored for the period.
 * - PUT /v1/reports/usage/actuals?from&to (DAY_CLOSE and REPORTS_VIEW, Idempotency-Key):
 *   replaces the period's rows in one transaction, audited. DAY_CLOSE is the managers' right
 *   to settle a reviewed period's figures; REPORTS_VIEW, because the rows are report figures.
 * - DELETE /v1/reports/usage/actuals?from&to (the same two): removes them, audited.
 */
export const reportUsageRoutes: FastifyPluginCallback = (app, _options, done) => {
  const range = (query: unknown) => {
    const r = parseWith(UsageReportQuerySchema, query, 'query');
    const days = (Date.parse(r.to) - Date.parse(r.from)) / DAY_MS + 1;
    if (days < 1)
      throw ApiError.badRequest('REPORT_RANGE_INVALID', 'The start date is after the end date');
    if (days > MAX_DAYS)
      throw ApiError.badRequest(
        'REPORT_RANGE_INVALID',
        `A report covers at most ${String(MAX_DAYS)} days`,
      );
    return r;
  };
  const store = () => {
    if (app.db === undefined)
      throw new ApiError(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database', {
        retryable: true,
      });
    return new UsageReportStore(app.db);
  };
  /** Reading the report uses the reports' own pool (wave R1, C4); saving stays on the hub's. */
  const reader = () => {
    const db = app.reportDb ?? app.db;
    if (db === undefined)
      throw new ApiError(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database', {
        retryable: true,
      });
    return new UsageReportStore(db);
  };
  /** Bringing usage in or removing it also needs the right to see the reports. */
  const mayChange = (request: FastifyRequest) => {
    const staff = requireStaff(request);
    if (!staff.permissions.includes('REPORTS_VIEW'))
      throw ApiError.forbidden('Report access is required to bring in or remove ProfitPlus usage');
    return staff;
  };
  const load = (query: unknown): Promise<UsageReport> => {
    const r = range(query);
    return reader().report(app.locationId, r, app.clock.now());
  };

  app.get('/reports/usage', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request.query),
  );

  app.get(
    '/reports/usage/actuals',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request): Promise<UsageActualsResponse> => {
      const r = range(request.query);
      return { actuals: await store().actuals(app.locationId, r) };
    },
  );

  app.put(
    '/reports/usage/actuals',
    {
      config: {
        auth: { permission: 'DAY_CLOSE' },
        idempotency: {
          scope: (request: FastifyRequest) => {
            const staff = mayChange(request);
            return `usage-actuals:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
          },
        },
      },
    },
    async (request): Promise<UsageActualsResponse> => {
      const staff = mayChange(request);
      const r = range(request.query);
      const body = parseWith(SaveUsageActualsRequestSchema, request.body, 'body');
      try {
        const actuals = await store().saveActuals(
          app.locationId,
          r,
          body,
          { employeeId: staff.employee.id, deviceId: staff.deviceId, requestId: request.id },
          { clock: app.clock, idGen: app.idGen },
        );
        return { actuals };
      } catch (error) {
        if (error instanceof UsageActualsError)
          throw ApiError.unprocessable('USAGE_ACTUALS_INVALID', error.message, {
            details: { issues: error.issues },
            ...(error.issues[0] === undefined ? {} : { path: error.issues[0].path }),
          });
        throw error;
      }
    },
  );

  app.delete(
    '/reports/usage/actuals',
    { config: { auth: { permission: 'DAY_CLOSE' } } },
    (request): Promise<DeleteUsageActualsResponse> => {
      const staff = mayChange(request);
      const r = range(request.query);
      return store().deleteActuals(
        app.locationId,
        r,
        { employeeId: staff.employee.id, deviceId: staff.deviceId, requestId: request.id },
        { clock: app.clock, idGen: app.idGen },
      );
    },
  );

  const params = z.object({ file: z.string() });
  app.get(
    '/reports/usage/:file',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request, reply) => {
      const { file } = parseWith(params, request.params, 'params');
      const section = UsageReportSectionSchema.safeParse(file.replace(/\.csv$/, ''));
      if (!file.endsWith('.csv') || !section.success) throw ApiError.notFound('Report');
      const report = await load(request.query);
      if (section.data === 'variance' && report.variance === null)
        throw ApiError.notFound('ProfitPlus usage for these dates');
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="usage-${section.data}-${report.from}-to-${report.to}.csv"`,
        )
        .send(toCsv(usageCsvRows(section.data, report)));
    },
  );
  done();
};

/** Thousandths as a plain decimal with three places: 1500 → "1.500", -250 → "-0.250". */
function thousandths(value: number): string {
  const digits = String(Math.abs(value)).padStart(4, '0');
  return `${value < 0 ? '-' : ''}${digits.slice(0, -3)}.${digits.slice(-3)}`;
}
/** Milli-ounces as ounces, three decimals. */
export const ouncesText = (milli: number): string => thousandths(milli);
/** Milli-ounces as pounds, three decimals, rounded half away from zero (16,000 to the pound). */
export function poundsText(milli: number): string {
  const abs = Math.abs(milli);
  const q = Math.floor(abs / 16);
  const rounded = (abs - q * 16) * 2 >= 16 ? q + 1 : q;
  return thousandths(milli < 0 ? -rounded : rounded);
}

/** One file of the usage report as CSV rows, header first. */
export function usageCsvRows(section: 'usage' | 'variance', r: UsageReport): CsvCell[][] {
  if (section === 'usage')
    return [
      ['Ingredient', 'Code', 'Theoretical oz', 'Theoretical lb'],
      ...r.usage.map((u) => [
        u.name,
        u.ingredientKey,
        ouncesText(u.theoreticalMilliOunces),
        poundsText(u.theoreticalMilliOunces),
      ]),
    ];
  return [
    [
      'Ingredient',
      'Code',
      'Theoretical oz',
      'Actual oz',
      'Variance oz',
      'Variance %',
      'Cost per lb',
      'Variance $',
    ],
    ...(r.variance?.rows ?? []).map((v) => [
      v.name,
      v.ingredientKey,
      ouncesText(v.theoreticalMilliOunces),
      v.actualMilliOunces === null ? '' : ouncesText(v.actualMilliOunces),
      v.varianceMilliOunces === null ? '' : ouncesText(v.varianceMilliOunces),
      v.varianceBps === null ? '' : csvPercent(v.varianceBps),
      v.costCentsPerLb === null ? '' : csvDollars(v.costCentsPerLb),
      v.varianceCents === null ? '' : csvDollars(v.varianceCents),
    ]),
  ];
}
