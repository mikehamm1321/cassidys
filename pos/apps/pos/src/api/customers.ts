import {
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
