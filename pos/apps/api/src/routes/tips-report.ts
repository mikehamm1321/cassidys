import type { FastifyPluginCallback } from 'fastify';
import { TipsReportQuerySchema } from '@cassidys/contracts';
import { DailyCloseError, TipsReportStore } from '@cassidys/database';
import { TipsDisagreeError } from '@cassidys/domain';
import { ApiError, parseWith } from '../errors';

/**
 * M6-T12d: GET /v1/reports/tips?date= — the tips the POS recorded per employee on one
 * business day. It needs what reading the daily close needs (REPORTS_VIEW) and writes
 * nothing: no idempotency key, no audit row, no outbox event.
 */
export const tipsReportRoutes: FastifyPluginCallback = (app, _options, done) => {
  app.get(
    '/reports/tips',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request) => {
      const query = parseWith(TipsReportQuerySchema, request.query, 'query');
      if (!app.db) throw ApiError.unavailable('The tips report needs the hub database');
      try {
        return await new TipsReportStore(app.db).report(
          app.locationId,
          query.date,
          app.clock.now(),
        );
      } catch (error) {
        if (error instanceof DailyCloseError)
          throw new ApiError(
            error.kind === 'FUTURE_DAY' ? 400 : 404,
            `DAILY_CLOSE_${error.kind}`,
            error.message,
          );
        // Never show a second answer beside the daily close: refuse and say why.
        if (error instanceof TipsDisagreeError)
          throw new ApiError(409, `TIPS_${error.kind}`, `${error.message}; tips not shown`);
        throw error;
      }
    },
  );
  done();
};
