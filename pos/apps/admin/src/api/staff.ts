import {
  EmployeeSchema,
  type CreateEmployeeRequest,
  type Employee,
  type RoleId,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/**
 * The Staff tab (w9): the hub's staff routes, owner only (STAFF_MANAGE). A PIN only ever
 * travels in a request body; it is never part of a URL and never kept here.
 */
const EmployeesSchema = EmployeeSchema.array();

export async function listStaff(): Promise<Employee[]> {
  const body = await request<{ employees?: unknown }>('GET', '/v1/staff');
  return EmployeesSchema.parse(body.employees);
}

export async function addStaff(add: CreateEmployeeRequest): Promise<Employee> {
  return EmployeeSchema.parse(
    await request<unknown>('POST', '/v1/staff', { body: JSON.stringify(add) }),
  );
}

export async function setStaffPin(employeeId: string, pin: string): Promise<void> {
  await request<undefined>('POST', `/v1/staff/${employeeId}/pin`, {
    body: JSON.stringify({ pin }),
  });
}

export async function setStaffRole(employeeId: string, roleId: RoleId): Promise<Employee> {
  return EmployeeSchema.parse(
    await request<unknown>('POST', `/v1/staff/${employeeId}/role`, {
      body: JSON.stringify({ roleId }),
    }),
  );
}

/** Fix a person's name (w13); the hub trims it and allows 1 to 60 characters. */
export async function renameStaff(employeeId: string, displayName: string): Promise<Employee> {
  return EmployeeSchema.parse(
    await request<unknown>('POST', `/v1/staff/${employeeId}/name`, {
      body: JSON.stringify({ displayName }),
    }),
  );
}

export async function deactivateStaff(employeeId: string): Promise<void> {
  await request<undefined>('POST', `/v1/staff/${employeeId}/deactivate`);
}

/** Bring someone back; they always get a new PIN (the hub requires one). */
export async function reactivateStaff(employeeId: string, pin: string): Promise<void> {
  await request<undefined>('POST', `/v1/staff/${employeeId}/reactivate`, {
    body: JSON.stringify({ pin }),
  });
}
