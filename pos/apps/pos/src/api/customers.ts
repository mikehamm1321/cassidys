import {
  AddressSuggestResponseSchema,
  CustomerSchema,
  CustomerSavedSchema,
  CustomerSearchSchema,
  type CustomerInput,
} from '@cassidys/contracts';
import { request } from './request';

export interface CustomerCommand {
  id: string;
  expectedVersion: number;
  details: CustomerInput;
  key: string;
}
export async function searchCustomers(phone: string, signal?: AbortSignal) {
  return CustomerSearchSchema.parse(
    await request(
      'GET',
      `/v1/customers/search?phone=${encodeURIComponent(phone)}`,
      signal ? { signal } : {},
    ),
  );
}
/**
 * Wave 11: street suggestions while typing. Sends the typed text and nothing else; the hub
 * answers NOT_CONFIGURED until the owner chooses a lookup service.
 */
export async function suggestAddresses(text: string, signal?: AbortSignal) {
  return AddressSuggestResponseSchema.parse(
    await request('POST', '/v1/address-suggestions', {
      body: { text },
      ...(signal ? { signal } : {}),
    }),
  );
}
export async function getCustomer(id: string) {
  return CustomerSchema.parse(await request('GET', `/v1/customers/${encodeURIComponent(id)}`));
}
export async function saveCustomer(command: CustomerCommand) {
  const creating = command.expectedVersion === 0;
  return CustomerSavedSchema.parse(
    await request(
      creating ? 'POST' : 'PATCH',
      creating ? '/v1/customers' : `/v1/customers/${encodeURIComponent(command.id)}`,
      {
        body: creating
          ? { id: command.id, details: command.details }
          : { expectedVersion: command.expectedVersion, details: command.details },
        headers: { 'idempotency-key': command.key },
      },
    ),
  );
}
