import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { DispatchPlanCommandSchema } from '@cassidys/contracts';
import { DispatchError, DispatchPlanError, DispatchPlanStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith, rethrowClosedBusinessDay } from '../errors';
import { shopFromZones } from './route-suggestions';

/**
 * Automatic delivery assignment (docs/specifications/AUTO_DISPATCH.md): the planned runs for
 * the board, the plan commands, and the planner's runs after every dispatch, shift and plan
 * command and on a timer.
 */
export function dispatchPlans(app: FastifyInstance): DispatchPlanStore {
  if (!app.db) throw ApiError.unavailable('Dispatch needs the hub database');
  return new DispatchPlanStore(app.db, app.clock, app.idGen, {
    shopFallback: async () =>
      shopFromZones((await app.menuSource.latest(app.locationId))?.document.delivery.zones),
  });
}

/**
 * Run the planner and never fail the caller: a command that succeeded stays succeeded. The log
 * carries the error's name and code only (messages can hold order data).
 */
export async function replanQuietly(app: FastifyInstance): Promise<void> {
  if (!app.db) return;
  try {
    await dispatchPlans(app).plan(app.locationId);
  } catch (error) {
    app.log.warn(errorFacts(error), 'dispatch planner failed');
  }
}

/** What may be logged about an error here: its name and code, never its message. */
function errorFacts(error: unknown): { errorName: string; code: unknown } {
  return {
    errorName: error instanceof Error ? error.name : typeof error,
    code: (error as { code?: unknown } | null)?.code,
  };
}

const mustReadBoard = (request: Parameters<typeof requireStaff>[0]) => {
  const staff = requireStaff(request);
  if (
    !staff.permissions.includes('DELIVERY_RUN_MANAGE') ||
    !staff.permissions.includes('CUSTOMER_VIEW')
  )
    throw new ApiError(
      403,
      'PERMISSION_DENIED',
      'Dispatch management and customer access are required',
    );
  return staff;
};

export const dispatchPlanRoutes: FastifyPluginCallback<{ intervalMs?: number }> = (
  app,
  options,
  done,
) => {
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      rethrowClosedBusinessDay(error);
      if (error instanceof ApiError) throw error;
      if (error instanceof DispatchPlanError)
        throw new ApiError(
          error.kind === 'FORBIDDEN' ? 403 : error.kind === 'KEY_REUSED' ? 422 : 409,
          `DISPATCH_PLAN_${error.kind}`,
          error.message,
        );
      // START leaves through the ordinary departure; its refusals keep their own codes.
      if (error instanceof DispatchError)
        throw new ApiError(
          error.kind === 'FORBIDDEN'
            ? 403
            : error.kind === 'NOT_FOUND'
              ? 404
              : error.kind === 'KEY_REUSED'
                ? 422
                : 409,
          `DISPATCH_${error.kind}`,
          error.message,
        );
      if ((error as { code?: string }).code === '23505')
        throw ApiError.conflict('DISPATCH_PLAN_CHANGED', 'Your run changed. Check it again.');
      // SQL diagnostics can contain customer data: the name and code only, never the message.
      app.log.error(errorFacts(error), 'automatic assignment failed');
      throw ApiError.unavailable('Automatic assignment is temporarily unavailable');
    }
  };

  app.get(
    '/dispatch/plan',
    { config: { auth: { permission: 'DELIVERY_DISPATCH' } } },
    async (request) => {
      mustReadBoard(request);
      return safe(() => dispatchPlans(app).board(app.locationId));
    },
  );

  app.post(
    '/dispatch/plan-commands',
    {
      config: {
        auth: { permission: 'DELIVERY_DISPATCH' },
        idempotency: {
          scope: (request) => {
            const staff = requireStaff(request);
            return `dispatch-plan:${app.locationId}:${staff.deviceId}:${staff.employee.id}:${staff.permissions.includes('DELIVERY_RUN_MANAGE')}`;
          },
        },
      },
    },
    async (request) => {
      const staff = requireStaff(request),
        command = parseWith(DispatchPlanCommandSchema, request.body, 'body');
      let saved;
      try {
        saved = await safe(() =>
          dispatchPlans(app).execute(app.locationId, command, {
            actor: { deviceId: staff.deviceId, employeeId: staff.employee.id },
            key: `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`,
            canManage: staff.permissions.includes('DELIVERY_RUN_MANAGE'),
          }),
        );
      } catch (error) {
        // "Changed" can mean a stop whose order left is still stored: tidy before the reload.
        if (error instanceof ApiError && error.code === 'DISPATCH_PLAN_CHANGED')
          await replanQuietly(app);
        throw error;
      }
      await replanQuietly(app);
      return saved;
    },
  );

  // The planner also runs on a timer, so an order the kitchen finished (or one that left)
  // is planned without anybody pressing anything. One run at a time; stopped on close.
  const every = options.intervalMs ?? 0;
  if (every > 0 && app.db) {
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    const tick = () => {
      void replanQuietly(app).finally(() => {
        if (!stopped) timer = setTimeout(tick, every).unref();
      });
    };
    app.addHook('onReady', (hookDone) => {
      timer = setTimeout(tick, every).unref();
      hookDone();
    });
    app.addHook('onClose', (_instance, hookDone) => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      hookDone();
    });
  }
  done();
};
