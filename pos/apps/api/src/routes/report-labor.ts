import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  LABOR_HOURLY_CSV,
  LABOR_OVERTIME_CSV,
  LABOR_SCHEDULE_CSV,
  LaborHourlyQuerySchema,
  LaborOvertimeQuerySchema,
  LaborRangeQuerySchema,
  TIME_EDITS_CSV,
  type LaborHourlyReport,
  type LaborHours,
  type LaborOvertimeReport,
  type LaborScheduleReport,
  type LaborScheduleStatus,
  type TimeEditPunch,
  type TimeEditsReport,
} from '@cassidys/contracts';
import { LaborDetailStore } from '@cassidys/database';
import {
  CALIFORNIA_LABOR,
  csvDollars,
  csvPercent,
  localDateTime,
  toCsv,
  type CsvCell,
  type LaborPolicy,
} from '@cassidys/domain';
import { ApiError, parseWith } from '../errors';

/** The longest range, as the daily labor report and the timesheet. */
const MAX_DAYS = 62;
const DAY_MS = 86_400_000;

/**
 * R3 labor depth (docs/specifications/LABOR_REPORTS.md). Read only: no audit row, no
 * idempotency key; each report is one read-only snapshot.
 *
 * - Labor dollars by hour (`/reports/labor/hourly`) are the owner's (PAY_RATES_MANAGE), as
 *   the daily labor report: with labor dollars per hour and the hours on the timesheet a
 *   manager could work out anyone's rate (Q-45).
 * - Planned against worked, the week's overtime and the time-punch edits are minutes and
 *   names only, for managers (TIME_MANAGE), who already see hours on the timesheet.
 *
 * Every table is also a CSV at `<report>/<table>.csv` with the same query and permission.
 */
export const reportLaborRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const owner = { config: { auth: { permission: 'PAY_RATES_MANAGE' } } } as const;
  const manage = { config: { auth: { permission: 'TIME_MANAGE' } } } as const;

  const store = () => {
    if (app.db === undefined)
      throw new ApiError(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database', {
        retryable: true,
      });
    return new LaborDetailStore(app.reportDb ?? app.db);
  };
  /** The time clock's policy, exactly as the daily labor report builds it. */
  const policy = (): LaborPolicy => ({
    ...CALIFORNIA_LABOR,
    timeZone: app.location.timeZone,
    workdayStart: app.location.businessDayCutoff.slice(0, 5),
  });
  const checkRange = (r: { from: string; to: string }) => {
    const days = (Date.parse(r.to) - Date.parse(r.from)) / DAY_MS + 1;
    if (days < 1)
      throw ApiError.badRequest('REPORT_RANGE_INVALID', 'The start date is after the end date');
    if (days > MAX_DAYS)
      throw ApiError.badRequest(
        'REPORT_RANGE_INVALID',
        `A labor report covers at most ${String(MAX_DAYS)} days`,
      );
  };

  const hourly = (request: FastifyRequest): Promise<LaborHourlyReport> => {
    const q = parseWith(LaborHourlyQuerySchema, request.query, 'query');
    checkRange(q);
    return store().hourly(app.locationId, {
      from: q.from,
      to: q.to,
      stepMinutes: q.step === '15' ? 15 : 60,
      policy: policy(),
      now: app.clock.now(),
    });
  };
  const schedule = (request: FastifyRequest): Promise<LaborScheduleReport> => {
    const q = parseWith(LaborRangeQuerySchema, request.query, 'query');
    checkRange(q);
    return store().schedule(app.locationId, { ...q, policy: policy(), now: app.clock.now() });
  };
  const overtime = (request: FastifyRequest): Promise<LaborOvertimeReport> => {
    const q = parseWith(LaborOvertimeQuerySchema, request.query, 'query');
    return store().overtime(app.locationId, {
      week: q.week,
      policy: policy(),
      now: app.clock.now(),
    });
  };
  const timeEdits = (request: FastifyRequest): Promise<TimeEditsReport> => {
    const q = parseWith(LaborRangeQuerySchema, request.query, 'query');
    checkRange(q);
    return store().timeEdits(app.locationId, { ...q, policy: policy(), now: app.clock.now() });
  };

  app.get('/reports/labor/hourly', owner, (request) => hourly(request));
  app.get('/reports/labor/schedule', manage, (request) => schedule(request));
  app.get('/reports/labor/overtime', manage, (request) => overtime(request));
  app.get('/reports/time-edits', manage, (request) => timeEdits(request));

  /** GET /v1/reports/<path>/<table>.csv with the report's own query and permission. */
  const csvRoute = <S extends string, R>(
    path: string,
    permission: 'PAY_RATES_MANAGE' | 'TIME_MANAGE',
    tables: readonly [S, ...S[]],
    load: (request: FastifyRequest) => Promise<R>,
    name: (r: R) => string,
    rows: (table: S, r: R) => CsvCell[][],
  ) => {
    const Table = z.enum(tables);
    const params = z.object({ file: z.string() });
    const access = { config: { auth: { permission } } };
    app.get(`/reports/${path}/:file`, access, async (request, reply: FastifyReply) => {
      const { file } = parseWith(params, request.params, 'params');
      const table = Table.safeParse(file.replace(/\.csv$/, ''));
      if (!file.endsWith('.csv') || !table.success) throw ApiError.notFound('Report');
      const r = await load(request);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="${path.replaceAll('/', '-')}-${table.data}-${name(r)}.csv"`,
        )
        .send(toCsv(rows(table.data, r)));
    });
  };

  const zone = () => app.location.timeZone;
  const local = (iso: string | null) => {
    if (iso === null) return '';
    const t = localDateTime(new Date(iso), zone());
    return `${t.date} ${t.time}`;
  };
  const breaksText = (p: TimeEditPunch | null) =>
    p === null
      ? ''
      : p.breaks
          .map(
            (b) =>
              `${b.kind === 'MEAL' ? 'Meal' : 'Rest'} ${local(b.startAt)} to ${b.endAt === null ? 'not ended' : local(b.endAt)}`,
          )
          .join('; ');

  csvRoute(
    'labor/hourly',
    'PAY_RATES_MANAGE',
    LABOR_HOURLY_CSV,
    hourly,
    (r) => `${r.from}-to-${r.to}-${String(r.stepMinutes)}min`,
    (_table, r) => {
      const line = (label: string, s: (typeof r.slots)[number] | typeof r.totals): CsvCell[] => [
        label,
        hours(s.workedMinutes),
        csvDollars(s.laborCents),
        hours(s.unpricedMinutes),
        csvDollars(s.netSalesCents),
        s.orders,
        s.laborBps === null ? '' : csvPercent(s.laborBps),
        s.salesPerLaborHourCents === null ? '' : csvDollars(s.salesPerLaborHourCents),
        s.ordersPerLaborHourHundredths === null ? '' : csvDollars(s.ordersPerLaborHourHundredths),
        s.laborCentsPerOrder === null ? '' : csvDollars(s.laborCentsPerOrder),
      ];
      return [
        [
          'Time',
          'Worked hours',
          'Labor',
          'Hours with no pay rate',
          'Net sales',
          'Orders',
          'Labor %',
          'Sales per labor hour',
          'Orders per labor hour',
          'Labor per order',
        ],
        ...r.slots.map((s) => line(`${s.start} to ${s.end}`, s)),
        ...(r.untimed.orders === 0
          ? []
          : [['No send time', '', '', '', csvDollars(r.untimed.netSalesCents), r.untimed.orders]]),
        line('Total', r.totals),
        ['Labor target %', csvPercent(r.laborTargetBps)],
      ];
    },
  );

  const STATUS: Record<LaborScheduleStatus, string> = {
    PLANNED_AND_WORKED: 'Planned and worked',
    UNPLANNED: 'Worked, not planned',
    NOT_CLOCKED_IN: 'Planned, did not clock in',
    UPCOMING: 'Planned, still ahead',
  };
  csvRoute(
    'labor/schedule',
    'TIME_MANAGE',
    LABOR_SCHEDULE_CSV,
    schedule,
    (r) => `${r.from}-to-${r.to}`,
    (table, r) => {
      switch (table) {
        case 'people':
          return [
            ['Date', 'Employee', 'Planned hours', 'Worked hours', 'Difference', 'Status'],
            ...r.rows.map((row) => [
              row.date,
              row.employee.displayName,
              hours(row.plannedMinutes),
              hours(row.workedMinutes),
              hours(row.differenceMinutes),
              STATUS[row.status],
            ]),
          ];
        case 'days':
          return [
            ['Date', 'Planned hours', 'Worked hours', 'Difference'],
            ...r.days.map((d) => [
              d.date,
              hours(d.plannedMinutes),
              hours(d.workedMinutes),
              hours(d.differenceMinutes),
            ]),
            [
              'Total',
              hours(r.totals.plannedMinutes),
              hours(r.totals.workedMinutes),
              hours(r.totals.differenceMinutes),
            ],
          ];
      }
    },
  );

  csvRoute(
    'labor/overtime',
    'TIME_MANAGE',
    LABOR_OVERTIME_CSV,
    overtime,
    (r) => `week-of-${r.weekStart}`,
    (_table, r) => {
      const split = (h: LaborHours) => [
        hours(h.workedMinutes),
        hours(h.regularMinutes),
        hours(h.overtimeMinutes),
        hours(h.doubleTimeMinutes),
      ];
      return [
        [
          'Employee',
          'Clocked in now',
          'Worked so far',
          'Regular so far',
          'Overtime so far',
          'Double time so far',
          'Planned still ahead',
          'Projected worked',
          'Projected regular',
          'Projected overtime',
          'Projected double time',
        ],
        ...r.people.map((p) => [
          p.employee.displayName,
          p.clockedIn ? 'Yes' : 'No',
          ...split(p.soFar),
          hours(p.plannedRemainingMinutes),
          ...split(p.projected),
        ]),
        [
          'Total',
          '',
          ...split(r.totals.soFar),
          hours(r.totals.plannedRemainingMinutes),
          ...split(r.totals.projected),
        ],
      ];
    },
  );

  csvRoute(
    'time-edits',
    'TIME_MANAGE',
    TIME_EDITS_CSV,
    timeEdits,
    (r) => `${r.from}-to-${r.to}`,
    (_table, r) => [
      [
        'Saved at',
        'Status',
        'Edit',
        'Employee',
        'Asked by',
        'Approved by',
        'Reason',
        'Clock in before',
        'Clock out before',
        'Breaks before',
        'Clock in after',
        'Clock out after',
        'Breaks after',
      ],
      ...r.edits.map((e) => [
        local(e.at),
        e.status === 'APPROVED' ? 'Approved' : 'Refused',
        e.kind === 'ADDED' ? 'Shift added' : 'Shift changed',
        e.employee.displayName,
        e.requestedBy.displayName,
        e.approvedBy?.displayName ?? '',
        e.reason,
        local(e.before?.clockInAt ?? null),
        e.before === null
          ? ''
          : e.before.clockOutAt === null
            ? 'still in'
            : local(e.before.clockOutAt),
        breaksText(e.before),
        local(e.after?.clockInAt ?? null),
        e.after === null
          ? ''
          : e.after.clockOutAt === null
            ? 'still in'
            : local(e.after.clockOutAt),
        breaksText(e.after),
      ]),
    ],
  );

  done();
};

/** Minutes as decimal hours, 8.50; negative for fewer worked than planned (−0.50). */
function hours(minutes: number): string {
  const hundredths = Math.round((Math.abs(minutes) * 100) / 60);
  return csvDollars(minutes < 0 ? -hundredths : hundredths);
}
