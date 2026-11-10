import { describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS, PermissionSchema, RoleIdSchema } from '@cassidys/contracts';
import { ROLE_PERMISSIONS, hasPermission, rolesGranting } from '../src/staff/index';

describe('role defaults (M3-T02)', () => {
  it('covers every role with valid, de-duplicated permission keys', () => {
    for (const role of RoleIdSchema.options) {
      const perms = ROLE_PERMISSIONS[role];
      expect(new Set(perms).size).toBe(perms.length);
      for (const p of perms) expect(PermissionSchema.safeParse(p).success).toBe(true);
    }
  });

  it('keeps money-sensitive actions away from cashiers and staff management with the owner', () => {
    for (const p of ['REFUND', 'ORDER_VOID_SENT', 'DISCOUNT_OVER_LIMIT', 'MENU_PUBLISH'] as const) {
      expect(hasPermission(ROLE_PERMISSIONS.CASHIER, p)).toBe(false);
      expect(hasPermission(ROLE_PERMISSIONS.MANAGER, p)).toBe(true);
    }
    // "No sale" opens the register and is pressed all day at the counter (Q-55, M6-T11):
    // cashiers may, with every press logged; cooks and drivers need a manager's PIN.
    expect(rolesGranting('NO_SALE')).toEqual(['CASHIER', 'MANAGER', 'OWNER']);
    expect(rolesGranting('STAFF_MANAGE')).toEqual(['OWNER']);
    expect(rolesGranting('REFUND')).toEqual(['MANAGER', 'OWNER']);
    expect(ROLE_PERMISSIONS.OWNER).toEqual(ALL_PERMISSIONS);
  });
});
