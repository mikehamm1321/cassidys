import { sql, type Kysely } from 'kysely';

/**
 * Staff, roles, devices and sessions (BLUEPRINT §10 group G, §14; M3-T02).
 *
 * - roles: permission sets as data (seeded from the defaults in
 *   packages/domain/src/staff/roles.ts; a test keeps the two equal).
 * - employees: PIN stored as a scrypt hash; per-employee lockout counters.
 * - devices (from M1) gains lockout counters: PIN-only login means failures
 *   are counted per device, not per employee.
 * - device_pairing_codes: short-lived single-use codes minted on the hub
 *   (`pnpm hub:pair`) or by a manager; a device trades one for its token.
 * - staff_sessions: bearer tokens stored hashed, with idle and absolute expiry.
 * - manager_overrides: second-PIN approvals, logged with a reason.
 */
const ROLES: { id: string; name: string; permissions: string[] }[] = [
  { id: 'CASHIER', name: 'Cashier', permissions: ['MENU_VIEW', 'ORDER_CREATE', 'ORDER_EDIT'] },
  { id: 'COOK', name: 'Cook', permissions: ['MENU_VIEW', 'KITCHEN_BUMP'] },
  { id: 'DRIVER', name: 'Driver', permissions: ['MENU_VIEW', 'DELIVERY_DISPATCH'] },
  {
    id: 'MANAGER',
    name: 'Manager',
    permissions: [
      'MENU_VIEW',
      'MENU_EDIT',
      'MENU_PUBLISH',
      'ORDER_CREATE',
      'ORDER_EDIT',
      'ORDER_VOID_SENT',
      'ORDER_CANCEL',
      'DISCOUNT_OVER_LIMIT',
      'PRICE_OVERRIDE',
      'REFUND',
      'NO_SALE',
      'KITCHEN_BUMP',
      'DELIVERY_DISPATCH',
      'REPORTS_VIEW',
      'DEVICE_REGISTER',
    ],
  },
  {
    id: 'OWNER',
    name: 'Owner',
    permissions: [
      'MENU_VIEW',
      'MENU_EDIT',
      'MENU_PUBLISH',
      'ORDER_CREATE',
      'ORDER_EDIT',
      'ORDER_VOID_SENT',
      'ORDER_CANCEL',
      'DISCOUNT_OVER_LIMIT',
      'PRICE_OVERRIDE',
      'REFUND',
      'NO_SALE',
      'KITCHEN_BUMP',
      'DELIVERY_DISPATCH',
      'REPORTS_VIEW',
      'DEVICE_REGISTER',
      'STAFF_MANAGE',
    ],
  },
];

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('roles')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('name', 'text', (c) => c.notNull())
    .addColumn('permissions', 'jsonb', (c) => c.notNull())
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .execute();
  for (const role of ROLES) {
    await sql`
      INSERT INTO roles (id, name, permissions)
      VALUES (${role.id}, ${role.name}, ${JSON.stringify(role.permissions)}::jsonb)
    `.execute(db);
  }

  await db.schema
    .createTable('employees')
    .addColumn('id', 'uuid', (c) => c.primaryKey())
    .addColumn('location_id', 'uuid', (c) => c.notNull().references('locations.id'))
    .addColumn('display_name', 'text', (c) => c.notNull())
    .addColumn('role_id', 'text', (c) => c.notNull().references('roles.id'))
    .addColumn('pin_hash', 'text', (c) => c.notNull())
    .addColumn('active', 'boolean', (c) => c.notNull().defaultTo(true))
    .addColumn('failed_pin_attempts', 'integer', (c) => c.notNull().defaultTo(0))
    .addColumn('locked_until', 'timestamptz')
    .addColumn('created_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .execute();
  await db.schema
    .createIndex('employees_location_active_idx')
    .on('employees')
    .columns(['location_id', 'active'])
    .execute();

  await db.schema
    .alterTable('devices')
    .addColumn('failed_pin_attempts', 'integer', (c) => c.notNull().defaultTo(0))
    .execute();
  await db.schema.alterTable('devices').addColumn('locked_until', 'timestamptz').execute();

  await db.schema
    .createTable('device_pairing_codes')
    .addColumn('id', 'uuid', (c) => c.primaryKey())
    .addColumn('location_id', 'uuid', (c) => c.notNull().references('locations.id'))
    .addColumn('code_hash', 'text', (c) => c.notNull())
    .addColumn('created_by_employee_id', 'uuid')
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addColumn('expires_at', 'timestamptz', (c) => c.notNull())
    .addColumn('used_at', 'timestamptz')
    .addColumn('used_by_device_id', 'uuid')
    .execute();
  await db.schema
    .createIndex('device_pairing_codes_lookup_idx')
    .on('device_pairing_codes')
    .columns(['location_id', 'code_hash'])
    .execute();

  await db.schema
    .createTable('staff_sessions')
    .addColumn('id', 'uuid', (c) => c.primaryKey())
    .addColumn('location_id', 'uuid', (c) => c.notNull().references('locations.id'))
    .addColumn('employee_id', 'uuid', (c) => c.notNull().references('employees.id'))
    .addColumn('device_id', 'uuid', (c) => c.notNull().references('devices.id'))
    .addColumn('token_hash', 'text', (c) => c.notNull().unique())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addColumn('last_seen_at', 'timestamptz', (c) => c.notNull())
    .addColumn('expires_at', 'timestamptz', (c) => c.notNull())
    .addColumn('idle_timeout_seconds', 'integer', (c) => c.notNull())
    .addColumn('revoked_at', 'timestamptz')
    .addColumn('revoke_reason', 'text')
    .execute();
  await db.schema
    .createIndex('staff_sessions_employee_idx')
    .on('staff_sessions')
    .columns(['employee_id', 'revoked_at'])
    .execute();

  await db.schema
    .createTable('manager_overrides')
    .addColumn('id', 'uuid', (c) => c.primaryKey())
    .addColumn('location_id', 'uuid', (c) => c.notNull().references('locations.id'))
    .addColumn('approved_by_employee_id', 'uuid', (c) => c.notNull().references('employees.id'))
    .addColumn('requested_by_session_id', 'uuid', (c) => c.references('staff_sessions.id'))
    .addColumn('device_id', 'uuid', (c) => c.notNull().references('devices.id'))
    .addColumn('permission', 'text', (c) => c.notNull())
    .addColumn('reason', 'text', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addColumn('expires_at', 'timestamptz', (c) => c.notNull())
    .addColumn('consumed_at', 'timestamptz')
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('manager_overrides').execute();
  await db.schema.dropTable('staff_sessions').execute();
  await db.schema.dropTable('device_pairing_codes').execute();
  await db.schema.alterTable('devices').dropColumn('locked_until').execute();
  await db.schema.alterTable('devices').dropColumn('failed_pin_attempts').execute();
  await db.schema.dropTable('employees').execute();
  await db.schema.dropTable('roles').execute();
}
