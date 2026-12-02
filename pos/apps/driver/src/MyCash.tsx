import { useMemo } from 'react';
import { CashDrawersSchema, CashSavedSchema, DriverCashViewSchema } from '@cassidys/contracts';
import { CashWorkspace, type CashAdapter } from '@cassidys/ui';
import { HubError, STAFF, feed, request, type Session } from './api';

export function MyCash({ session }: { session: Session }) {
  const adapter = useMemo<CashAdapter>(() => {
    const token = sessionStorage.getItem(STAFF);
    return {
      load: async (id) =>
        DriverCashViewSchema.nullable().parse(
          await request('GET', id ? `/v1/cash/shifts/${encodeURIComponent(id)}` : '/v1/cash/mine'),
        ),
      drawers: async () => CashDrawersSchema.parse(await request('GET', '/v1/cash/drawers')),
      send: async (saved) =>
        CashSavedSchema.parse(await request('POST', '/v1/cash/commands', saved.command, saved.key)),
      subscribe: (refresh, status) =>
        feed(session.locationId, refresh, status, ['dispatch', 'money']),
      valid: () => !!token && token === sessionStorage.getItem(STAFF),
      error: (cause) => ({
        status: cause instanceof HubError ? cause.status : 0,
        retryable: !(cause instanceof HubError) || cause.retryable,
        message:
          cause instanceof Error ? cause.message : 'Cash request failed. Retry the saved action.',
      }),
    };
  }, [session.locationId, session.sessionId]);
  return (
    <CashWorkspace
      scope={{
        locationId: session.locationId,
        deviceId: session.deviceId,
        employeeId: session.employee.id,
      }}
      adapter={adapter}
      canManage={false}
    />
  );
}
