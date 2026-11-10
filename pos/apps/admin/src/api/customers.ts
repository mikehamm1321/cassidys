import {
  CustomerErasureSchema,
  CustomerExportSchema,
  CustomerSchema,
  CustomerSearchSchema,
  type Customer,
  type CustomerErasure,
  type CustomerErasureReason,
  type CustomerExport,
  type CustomerSearch,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** M10-T08 privacy: find a customer by phone (CUSTOMER_VIEW). */
export async function searchCustomers(phone: string): Promise<CustomerSearch> {
  const query = new URLSearchParams({ phone }).toString();
  return CustomerSearchSchema.parse(await request<unknown>('GET', `/v1/customers/search?${query}`));
}

export async function getCustomer(id: string): Promise<Customer> {
  return CustomerSchema.parse(await request<unknown>('GET', `/v1/customers/${id}`));
}

/** Everything the hub holds about the customer (CUSTOMER_PRIVACY); the hub logs who asked. */
export async function exportCustomer(id: string): Promise<CustomerExport> {
  return CustomerExportSchema.parse(
    await request<unknown>('GET', `/v1/customers/${id}/privacy-export`),
  );
}

/** Erase the customer (CUSTOMER_PRIVACY). Cannot be undone; refused while orders are open. */
export async function eraseCustomer(
  id: string,
  reason: CustomerErasureReason,
): Promise<CustomerErasure> {
  return CustomerErasureSchema.parse(
    await request<unknown>('POST', `/v1/customers/${id}/erase`, {
      body: JSON.stringify({ reason }),
      headers: { 'idempotency-key': crypto.randomUUID() },
    }),
  );
}
