import { ALL_PERMISSIONS, type Permission, type RoleId } from '@cassidys/contracts';

/**
 * Default permission sets per role (BLUEPRINT §14, pizza-pos-domain skill,
 * Q-07 defaults). The database `roles` table starts from these and the owner
 * may edit them later (STAFF_MANAGE); the hub reads the table, not this file,
 * at runtime. A test keeps the migration's copy equal to this one.
 */
export const ROLE_PERMISSIONS: Readonly<Record<RoleId, readonly Permission[]>> = {
  CASHIER: [
    'MENU_VIEW',
    'ORDER_CREATE',
    'ORDER_EDIT',
    'CUSTOMER_VIEW',
    'CUSTOMER_EDIT',
    'CARD_COLLECT',
    'PAYMENT_RECORD',
    // No NO_SALE: "no sales need manager" (owner, 2026-11-14, Q-73; it was Q-55's default).
  ],
  COOK: ['MENU_VIEW', 'KITCHEN_BUMP'],
  DRIVER: ['MENU_VIEW', 'DELIVERY_DISPATCH', 'CASH_COLLECT'],
  // Pay rates are private to the owner (M9-T09); managers see labor totals in the reports.
  MANAGER: ALL_PERMISSIONS.filter((p) => p !== 'STAFF_MANAGE' && p !== 'PAY_RATES_MANAGE'),
  OWNER: ALL_PERMISSIONS,
};

export const ROLE_NAMES: Readonly<Record<RoleId, string>> = {
  CASHIER: 'Cashier',
  COOK: 'Cook',
  DRIVER: 'Driver',
  MANAGER: 'Manager',
  OWNER: 'Owner',
};

export function hasPermission(granted: readonly Permission[], needed: Permission): boolean {
  return granted.includes(needed);
}

/** Roles that may approve a manager override for `permission` under the defaults. */
export function rolesGranting(permission: Permission): RoleId[] {
  return (Object.keys(ROLE_PERMISSIONS) as RoleId[]).filter((role) =>
    ROLE_PERMISSIONS[role].includes(permission),
  );
}
