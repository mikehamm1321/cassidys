import { expect, it } from 'vitest';
import { TopicSchema, TOPIC_PREFIXES } from '@cassidys/contracts';
import { topicAllowed } from '../src/ws/plugin';
it('registers ID-only money notifications and limits subscriptions to cash staff at their own location', () => {
  expect(TopicSchema.safeParse('money.location').success).toBe(true);
  expect(TOPIC_PREFIXES).toContain('money');
  const device = { locationId: 'location', deviceId: 'device', employeeId: null };
  expect(topicAllowed(device, 'money.location')).toBe(false);
  expect(topicAllowed({ ...device, employeeId: 'cashier' }, 'money.location')).toBe(false);
  const driver = { ...device, employeeId: 'driver', permissions: ['CASH_COLLECT' as const] };
  expect(topicAllowed(driver, 'money.location')).toBe(true);
  expect(topicAllowed(driver, 'money.other')).toBe(false);
});
