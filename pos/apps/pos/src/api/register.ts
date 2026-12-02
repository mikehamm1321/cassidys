import {
  NoSaleResultSchema,
  PaymentReminderRemovedResultSchema,
  RegisterStateSchema,
  type NoSaleRequest,
  type PaymentReminderRemoved,
  type NoSaleResult,
  type RegisterState,
} from '@cassidys/contracts';
import { request } from './request';

export type { NoSaleResult, RegisterState } from '@cassidys/contracts';

/** This terminal's register (M6-T11): the printer its cash drawer hangs on, if any. */
export async function getRegister(signal?: AbortSignal): Promise<RegisterState> {
  return RegisterStateSchema.parse(await request('GET', '/v1/register', signal ? { signal } : {}));
}

/** A manager names the printer this terminal's drawer hangs on; null: no drawer here. */
export async function setRegisterDrawer(printerId: string | null): Promise<RegisterState> {
  return RegisterStateSchema.parse(
    await request('PUT', '/v1/register/drawer', { body: { printerId } }),
  );
}

/**
 * "No sale": open the register without a payment. Always logged with who pressed it.
 * `key` identifies one press: asking again with the same key is the same opening.
 */
export async function noSale(body: NoSaleRequest, key: string): Promise<NoSaleResult> {
  return NoSaleResultSchema.parse(
    await request('POST', '/v1/register/no-sale', { body, headers: { 'idempotency-key': key } }),
  );
}

/**
 * Q-93: tells the hub a person removed a "payment taken, not recorded" reminder, for the
 * activity log. `key` is the removal's own id: told again with it, it is written once.
 */
export async function tellReminderRemoved(
  report: PaymentReminderRemoved,
  key: string,
): Promise<void> {
  PaymentReminderRemovedResultSchema.parse(
    await request('POST', '/v1/payment-reminders/removed', {
      body: report,
      headers: { 'idempotency-key': key },
    }),
  );
}
