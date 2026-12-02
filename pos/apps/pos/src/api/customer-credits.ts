import {
  CustomerCreditChangeSchema,
  CustomerCreditsSchema,
  GrantCustomerCreditRequestSchema,
  RemoveCustomerCreditRequestSchema,
  type CustomerCreditChange,
  type CustomerCredits,
  type GrantCustomerCreditRequest,
  type RemoveCustomerCreditRequest,
} from '@cassidys/contracts';
import { request } from './request';

/**
 * Customer credits (ADR-0019, docs/specifications/CUSTOMER_CREDITS.md §4). Every amount is
 * whole cents. A grant or a removal always needs a manager's PIN: sent without `overrideId`
 * the hub answers 403 PERMISSION_DENIED with `{ permission: 'CUSTOMER_CREDIT', overridable:
 * true, challenge }`, whoever is signed in. The screen then asks for the PIN and sends the
 * same request again with the approval and THE SAME idempotency key.
 */
const creditsPath = (customerId: string, suffix = ''): string =>
  `/v1/customers/${encodeURIComponent(customerId)}/credits${suffix}`;

/** GET /v1/customers/:customerId/credits: the balance, the newest entries, the hub's limit. */
export async function getCustomerCredits(
  customerId: string,
  signal?: AbortSignal,
): Promise<CustomerCredits> {
  return CustomerCreditsSchema.parse(
    await request('GET', creditsPath(customerId), signal ? { signal } : {}),
  );
}

/** POST /v1/customers/:customerId/credits. The body is checked before it leaves (integer cents). */
export async function grantCustomerCredit(
  customerId: string,
  grant: GrantCustomerCreditRequest,
  idempotencyKey: string,
): Promise<CustomerCreditChange> {
  const body = GrantCustomerCreditRequestSchema.parse(grant);
  return CustomerCreditChangeSchema.parse(
    await request('POST', creditsPath(customerId), {
      body,
      headers: { 'idempotency-key': idempotencyKey },
    }),
  );
}

/** POST /v1/customers/:customerId/credits/remove: a manager's correction, never past the balance. */
export async function removeCustomerCredit(
  customerId: string,
  removal: RemoveCustomerCreditRequest,
  idempotencyKey: string,
): Promise<CustomerCreditChange> {
  const body = RemoveCustomerCreditRequestSchema.parse(removal);
  return CustomerCreditChangeSchema.parse(
    await request('POST', creditsPath(customerId, '/remove'), {
      body,
      headers: { 'idempotency-key': idempotencyKey },
    }),
  );
}
