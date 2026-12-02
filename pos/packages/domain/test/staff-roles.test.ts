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
    // "No sales need manager" (owner, 2026-11-14, Q-73): every press by anyone else needs a
    // manager's PIN, and is logged with both names.
    expect(rolesGranting('NO_SALE')).toEqual(['MANAGER', 'OWNER']);
    expect(rolesGranting('STAFF_MANAGE')).toEqual(['OWNER']);
    expect(rolesGranting('REFUND')).toEqual(['MANAGER', 'OWNER']);
    expect(ROLE_PERMISSIONS.OWNER).toEqual(ALL_PERMISSIONS);
  });
});
