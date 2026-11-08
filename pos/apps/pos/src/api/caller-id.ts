import { IncomingCallDetailsSchema, RecentCallsSchema } from '@cassidys/contracts';
import { request } from './request';

export async function recentCalls() {
  return RecentCallsSchema.parse(await request('GET', '/v1/calls/recent'));
}
export async function getIncomingCall(id: string) {
  return IncomingCallDetailsSchema.parse(
    await request('GET', `/v1/calls/${encodeURIComponent(id)}`),
  );
}
