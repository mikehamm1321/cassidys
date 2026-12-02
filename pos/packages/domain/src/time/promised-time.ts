import type { Fulfillment, FulfillmentType, PromiseEstimate } from '@cassidys/contracts';

export interface PromisePolicy {
  baseMinutes: Record<FulfillmentType, number>;
  minutesPerOpenOrder: number;
  maxLoadMinutes: number;
}

/** Hub-only estimate. Counts are distinct active production orders, never paper copies. */
export function estimatePromise(input: {
  now: Date;
  fulfillment: Fulfillment;
  openOrders: number;
  policy: PromisePolicy;
  timeZone: string;
}): PromiseEstimate {
  const { now, fulfillment, openOrders, policy, timeZone } = input;
  if (!Number.isFinite(now.getTime()) || !Number.isSafeInteger(openOrders) || openOrders < 0)
    throw new RangeError('Invalid estimate time or kitchen load');
  for (const minutes of [
    ...Object.values(policy.baseMinutes),
    policy.minutesPerOpenOrder,
    policy.maxLoadMinutes,
  ]) {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 360)
      throw new RangeError('Invalid preparation policy');
  }
  new Intl.DateTimeFormat('en-US', { timeZone }).format(now);
  const scheduled = fulfillment.scheduledAt;
  if (scheduled && !Number.isFinite(Date.parse(scheduled)))
    throw new RangeError('Invalid requested time');
  const baseMinutes = scheduled ? 0 : policy.baseMinutes[fulfillment.type];
  const loadMinutes = scheduled
    ? 0
    : Math.min(openOrders * policy.minutesPerOpenOrder, policy.maxLoadMinutes);
  return {
    promisedAt:
      scheduled ?? new Date(now.getTime() + (baseMinutes + loadMinutes) * 60000).toISOString(),
    calculatedAt: now.toISOString(),
    timeZone,
    basis: scheduled ? 'SCHEDULED' : 'BASE_PLUS_LOAD',
    baseMinutes,
    loadMinutes,
    openOrders: scheduled ? 0 : openOrders,
  };
}
