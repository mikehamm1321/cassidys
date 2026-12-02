import { useMemo } from 'react';
import { CashDrawersSchema, CashSavedSchema, DriverCashViewSchema } from '@cassidys/contracts';
import { CashWorkspace, type CashAdapter, type CashScope } from '@cassidys/ui';
import { ApiError, request, staffToken } from '../api';
import { openCashFeed } from '../api/realtime';

export function CashPanel({
  scope,
  shiftId,
  driverName,
  canManage,
}: {
  scope: CashScope;
  shiftId?: string | undefined;
  driverName?: string | undefined;
  canManage: boolean;
}) {
  const adapter = useMemo<CashAdapter>(() => {
    const token = staffToken();
    return {
      load: async (id) =>
        DriverCashViewSchema.nullable().parse(
          await request('GET', id ? `/v1/cash/shifts/${encodeURIComponent(id)}` : '/v1/cash/mine'),
        ),
      drawers: async () => CashDrawersSchema.parse(await request('GET', '/v1/cash/drawers')),
      send: async (saved) =>
        CashSavedSchema.parse(
          await request('POST', '/v1/cash/commands', {
            body: saved.command,
            headers: { 'idempotency-key': saved.key },
            signal: AbortSignal.timeout(10000),
          }),
        ),
      subscribe: (refresh, status) =>
        openCashFeed({
          locationId: scope.locationId,
          onRefresh: refresh,
          onStatus: (state) => {
            status(state === 'open');
          },
        }),
      valid: () => token !== undefined && token === staffToken(),
      error: (cause) => ({
        status: cause instanceof ApiError ? cause.status : 0,
        retryable: !(cause instanceof ApiError) || cause.retryable,
        message:
          cause instanceof Error ? cause.message : 'Cash request failed. Retry the saved action.',
      }),
    };
  }, [scope.locationId]);
  return (
    <CashWorkspace
      scope={scope}
      adapter={adapter}
      shiftId={shiftId}
      driverName={driverName}
      canManage={canManage}
    />
  );
}
