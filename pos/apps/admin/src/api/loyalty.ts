import {
  LoyaltyAccountSchema,
  LoyaltySettingsSchema,
  type LoyaltyAccount,
  type LoyaltySettings,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** M8-T10a loyalty points: the switch and rate (anyone who reads customers). */
export async function getLoyaltySettings(): Promise<LoyaltySettings> {
  return LoyaltySettingsSchema.parse(await request<unknown>('GET', '/v1/loyalty/settings'));
}

/** Change the switch or rate (owner and managers; on the audit log). */
export async function saveLoyaltySettings(settings: LoyaltySettings): Promise<LoyaltySettings> {
  return LoyaltySettingsSchema.parse(
    await request<unknown>('PUT', '/v1/loyalty/settings', { body: JSON.stringify(settings) }),
  );
}

/** A customer's balance and history, newest first. */
export async function getLoyaltyAccount(customerId: string): Promise<LoyaltyAccount> {
  return LoyaltyAccountSchema.parse(
    await request<unknown>('GET', `/v1/loyalty/customers/${encodeURIComponent(customerId)}`),
  );
}

/** Record the customer's yes (join) or no (leave). */
export async function setLoyaltyMembership(
  customerId: string,
  action: 'join' | 'leave',
): Promise<LoyaltyAccount> {
  return LoyaltyAccountSchema.parse(
    await request<unknown>(
      'POST',
      `/v1/loyalty/customers/${encodeURIComponent(customerId)}/${action}`,
      { body: '{}', headers: { 'idempotency-key': crypto.randomUUID() } },
    ),
  );
}

/** A manager's correction with a reason. `key` stays the same when the same press is retried. */
export async function adjustLoyalty(
  customerId: string,
  points: number,
  reason: string,
  key: string,
): Promise<LoyaltyAccount> {
  return LoyaltyAccountSchema.parse(
    await request<unknown>(
      'POST',
      `/v1/loyalty/customers/${encodeURIComponent(customerId)}/adjust`,
      { body: JSON.stringify({ points, reason }), headers: { 'idempotency-key': key } },
    ),
  );
}
